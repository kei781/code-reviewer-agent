import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import {
  createGitHubAppInstallationTokenProvider
} from "../adapters/github/githubAppInstallationToken.js";
import { createGitHubPullRequestMetadataProvider } from "../adapters/github/githubPullRequestMetadataProvider.js";
import { createGitHubRestClient, type GitHubFetch } from "../adapters/github/githubRestClient.js";
import { createGitHubReviewPublisher } from "../adapters/github/githubReviewPublisher.js";
import { createCommandWrapperModelEgressEnforcer } from "../adapters/network/commandWrapperModelEgressEnforcer.js";
import {
  createModelEgressGuard,
  type ModelEgressEnforcer,
  type ModelEgressGuard
} from "../adapters/network/modelEgressGuard.js";
import { createTrustedLocalCliModelEgressEnforcer } from "../adapters/network/trustedLocalCliModelEgressEnforcer.js";
import { createClaudeCodeFollowUpResponderAdapter } from "../adapters/orchestrator/claudeCodeFollowUpResponderAdapter.js";
import { createClaudeCodeOrchestratorAdapter } from "../adapters/orchestrator/claudeCodeOrchestratorAdapter.js";
import { buildAgentEnvironment } from "../adapters/orchestrator/agentEnvironment.js";
import { createSqliteReviewStateStore } from "../adapters/state/sqliteReviewStateStore.js";
import { createNodeCommandRunner, type CommandRunner } from "../adapters/workspace/commandRunner.js";
import { createGitWorkspaceAdapter } from "../adapters/workspace/gitWorkspaceAdapter.js";
import {
  getProcessEnvironment,
  loadConfig,
  type Config,
  type ConfigEnvSource,
  type ConfigLoadResult,
  type ConfigKey,
  type OptionalConfigKey
} from "../shared/config.js";
import { log } from "../shared/log.js";
import { createReviewHttpServer, type ReviewHttpServerOptions } from "./httpServer.js";
import { createWebhookDispatcher, type WebhookDispatcher, type WebhookDispatchResult } from "./webhookDispatcher.js";

export interface ConfigFailureSummary {
  readonly missingKeys: readonly ConfigKey[];
  readonly invalidKeys: readonly (ConfigKey | OptionalConfigKey)[];
}

export interface RuntimeServerOptions {
  readonly onRecognizedWebhook?: ReviewHttpServerOptions["onRecognizedWebhook"];
}

export interface RuntimeWebhookDispatcher extends WebhookDispatcher {
  close(): void;
}

export interface RuntimeWebhookDispatcherOptions {
  readonly privateKeyPem?: string;
  readonly githubFetch?: GitHubFetch;
  readonly commandRunner?: CommandRunner;
  readonly modelEgressEnforcer?: ModelEgressEnforcer;
  readonly baseEnv?: ConfigEnvSource;
}

export interface RuntimeAuthPreflightOptions {
  readonly commandRunner?: CommandRunner;
  readonly baseEnv?: ConfigEnvSource;
  readonly codexCommand?: string;
}

const defaultCodexCommand = "codex";

export function createRuntimeServer(config: Config, options: RuntimeServerOptions = {}): Server {
  return createReviewHttpServer({
    webhookSecret: config.github.webhookSecret,
    repoAllowlist: config.repoAllowlist,
    ...(options.onRecognizedWebhook === undefined ? {} : { onRecognizedWebhook: options.onRecognizedWebhook })
  });
}

export function createRuntimeWebhookDispatcher(
  config: Config,
  options: RuntimeWebhookDispatcherOptions = {}
): RuntimeWebhookDispatcher {
  const baseEnv = options.baseEnv ?? getProcessEnvironment();
  const commandRunner = options.commandRunner ?? createNodeCommandRunner({ baseEnv });
  const githubClient = createGitHubRestClient(
    options.githubFetch === undefined ? {} : { fetch: options.githubFetch }
  );
  const tokenProvider = createGitHubAppInstallationTokenProvider({
    appId: config.github.appId,
    privateKeyPem: options.privateKeyPem ?? readFileSync(config.github.privateKeyPath, "utf8"),
    client: githubClient
  });
  const metadataProvider = createGitHubPullRequestMetadataProvider({
    tokenProvider,
    client: githubClient
  });
  const publisher = createGitHubReviewPublisher({
    tokenProvider,
    client: githubClient
  });
  const stateStore = createSqliteReviewStateStore({
    databasePath: config.server.databasePath
  });
  const workspace = createGitWorkspaceAdapter({
    workspaceRoot: config.server.workspaceRoot,
    commandRunner
  });
  const egressGuard = createRuntimeModelEgressGuard(config, options.modelEgressEnforcer);
  const orchestrator = createClaudeCodeOrchestratorAdapter({
    command: config.orchestrator.command,
    commandRunner,
    egressGuard,
    baseEnv,
    idleTimeoutMs: config.orchestrator.idleTimeoutMs
  });
  const responder = createClaudeCodeFollowUpResponderAdapter({
    command: config.orchestrator.command,
    commandRunner,
    egressGuard,
    baseEnv,
    idleTimeoutMs: config.orchestrator.idleTimeoutMs
  });
  const dispatcher = createWebhookDispatcher({
    metadataProvider,
    reviewPorts: {
      stateStore,
      workspace,
      orchestrator,
      publisher
    },
    reviewerMentionPorts: {
      stateStore,
      responder,
      publisher
    }
  });

  return Object.assign(
    async (input: Parameters<WebhookDispatcher>[0]): Promise<WebhookDispatchResult> => dispatcher(input),
    {
      close() {
        stateStore.close();
      }
    }
  );
}

export function createRuntimeModelEgressGuard(
  config: Config,
  overrideEnforcer: ModelEgressEnforcer | undefined
): ModelEgressGuard {
  if (config.modelEgress.mode === "command-wrapper") {
    return createModelEgressGuard({
      allowlist: config.modelEgress.allowlist,
      enforce:
        overrideEnforcer ??
        createCommandWrapperModelEgressEnforcer({
          wrapperCommand: config.modelEgress.wrapper.command,
          wrapperArgs: config.modelEgress.wrapper.args
        })
    });
  }

  return createModelEgressGuard({
    allowlist: [],
    requireAllowlist: false,
    enforce: overrideEnforcer ?? createTrustedLocalCliModelEgressEnforcer()
  });
}

export function summarizeConfigFailure(result: Extract<ConfigLoadResult, { readonly ok: false }>): ConfigFailureSummary {
  return {
    missingKeys: result.missingKeys,
    invalidKeys: result.invalidValues.map((invalidValue) => invalidValue.key)
  };
}

export function closeReviewServer(server: Server): Promise<void> {
  if (!server.listening) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

export async function main(): Promise<void> {
  const loadedConfig = loadConfig();

  if (loadedConfig.ok === false) {
    const summary = summarizeConfigFailure(loadedConfig);
    log("review server config failed", {
      level: "error",
      metadata: {
        missingKeys: summary.missingKeys,
        invalidKeys: summary.invalidKeys
      }
    });
    process.exitCode = 1;
    return;
  }

  await runRuntimeAuthPreflight(loadedConfig.config);

  const webhookDispatcher = createRuntimeWebhookDispatcher(loadedConfig.config);
  const server = createRuntimeServer(loadedConfig.config, {
    async onRecognizedWebhook(input) {
      await webhookDispatcher(input);
    }
  });
  installShutdownHandlers(server, [() => webhookDispatcher.close()]);
  await listen(server, loadedConfig.config.server.host, loadedConfig.config.server.port);
  log("review server started", {
    level: "info",
    metadata: {
      host: loadedConfig.config.server.host,
      port: loadedConfig.config.server.port
    }
  });
}

export async function runRuntimeAuthPreflight(
  config: Config,
  options: RuntimeAuthPreflightOptions = {}
): Promise<void> {
  const baseEnv = options.baseEnv ?? getProcessEnvironment();
  const commandRunner = options.commandRunner ?? createNodeCommandRunner({ baseEnv });
  const authEnv = buildAgentEnvironment(baseEnv);
  const codexCommand = options.codexCommand ?? defaultCodexCommand;

  const claudeStatus = await commandRunner.run({
    executable: config.orchestrator.command,
    args: ["auth", "status"],
    env: authEnv,
    envMode: "replace"
  });

  if (claudeStatus.exitCode !== 0) {
    throw new Error(
      `Claude auth preflight failed with exit code ${claudeStatus.exitCode}: ${readAuthFailureOutput(claudeStatus)}`
    );
  }

  const claudeAuth = parseClaudeAuthStatus(claudeStatus.stdout);
  if (claudeAuth.loggedIn !== true) {
    throw new Error(`Claude auth preflight failed: claude is not logged in: ${readAuthFailureOutput(claudeStatus)}`);
  }

  const codexStatus = await commandRunner.run({
    executable: codexCommand,
    args: ["login", "status"],
    env: authEnv,
    envMode: "replace"
  });

  if (codexStatus.exitCode !== 0) {
    throw new Error(
      `Codex auth preflight failed with exit code ${codexStatus.exitCode}: ${readAuthFailureOutput(codexStatus)}`
    );
  }

  if (!isCodexLoggedIn(codexStatus.stdout, codexStatus.stderr)) {
    throw new Error(`Codex auth preflight failed: codex is not logged in: ${readAuthFailureOutput(codexStatus)}`);
  }
}

function installShutdownHandlers(server: Server, cleanup: readonly (() => void | Promise<void>)[] = []): void {
  const shutdown = (signal: NodeJS.Signals): void => {
    void (async () => {
      try {
        await closeReviewServer(server);
      } catch (error: unknown) {
        log("review server shutdown failed", {
          level: "error",
          metadata: { signal, message: error instanceof Error ? error.message : "unknown error" }
        });
        process.exitCode = 1;
        return;
      }

      await runShutdownCleanup(cleanup, signal);
      log("review server stopped", { level: "info", metadata: { signal } });
    })();
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function runShutdownCleanup(
  cleanup: readonly (() => void | Promise<void>)[],
  signal: NodeJS.Signals
): Promise<void> {
  const results = await Promise.allSettled(cleanup.map((cleanupTask) => Promise.resolve().then(cleanupTask)));

  for (const result of results) {
    if (result.status === "rejected") {
      log("review server cleanup failed", {
        level: "error",
        metadata: {
          signal,
          message: result.reason instanceof Error ? result.reason.message : "unknown error"
        }
      });
    }
  }
}

function listen(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function parseClaudeAuthStatus(stdout: string): { readonly loggedIn?: boolean } {
  try {
    const parsed = JSON.parse(stdout) as { readonly loggedIn?: boolean };
    return parsed;
  } catch {
    throw new Error("Claude auth preflight failed: claude auth status did not return parseable JSON");
  }
}

function isCodexLoggedIn(stdout: string, stderr: string): boolean {
  if (hasCodexLoggedInSignal(stdout) || hasCodexLoggedInSignal(stderr)) {
    return true;
  }

  if (hasCodexLoggedOutSignal(stdout) || hasCodexLoggedOutSignal(stderr)) {
    return false;
  }

  return false;
}

function hasCodexLoggedInSignal(output: string): boolean {
  return /^logged in\b/im.test(output);
}

function hasCodexLoggedOutSignal(output: string): boolean {
  return /^not logged in\b/im.test(output);
}

function readAuthFailureOutput(result: { readonly stdout: string; readonly stderr: string }): string {
  const combined = `${result.stderr}\n${result.stdout}`.trim();
  return combined.length > 0 ? combined : "no stderr/stdout";
}
