import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createGitHubAppInstallationTokenProvider } from "../adapters/github/githubAppInstallationToken.js";
import {
  createGitHubPullRequestMetadataProvider,
  type PullRequestMetadataProvider
} from "../adapters/github/githubPullRequestMetadataProvider.js";
import { createGitHubRestClient, type GitHubFetch, type GitHubPullRequestDetails } from "../adapters/github/githubRestClient.js";
import { createGitHubReviewPublisher } from "../adapters/github/githubReviewPublisher.js";
import type { ModelEgressEnforcer } from "../adapters/network/modelEgressGuard.js";
import { createClaudeCodeOrchestratorAdapter } from "../adapters/orchestrator/claudeCodeOrchestratorAdapter.js";
import { createSqliteReviewStateStore } from "../adapters/state/sqliteReviewStateStore.js";
import { createNodeCommandRunner, type CommandRunner } from "../adapters/workspace/commandRunner.js";
import { createGitWorkspaceAdapter } from "../adapters/workspace/gitWorkspaceAdapter.js";
import {
  runEnsembleReview,
  type PullRequestWebhookAction,
  type PullRequestWebhookEvent,
  type ReviewRunResult,
  type ReviewServerPorts,
  type ReviewStateKey
} from "../app/runEnsembleReview.js";
import { getProcessEnvironment, loadConfig, type Config, type ConfigEnvSource } from "../shared/config.js";
import { log } from "../shared/log.js";
import { createRuntimeModelEgressGuard, summarizeConfigFailure } from "./main.js";

export interface ParsedPullRequestUrl {
  readonly repositoryFullName: string;
  readonly pullRequestNumber: number;
}

// Accepts e.g. https://github.com/owner/repo/pull/42 (optionally with /files, ?query, #frag).
const pullRequestUrlPattern = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/u;

export function parsePullRequestUrl(url: string): ParsedPullRequestUrl {
  const match = pullRequestUrlPattern.exec(url.trim());

  if (match === null) {
    throw new Error(`Not a GitHub pull request URL: ${url}`);
  }

  const [, owner, repo, numberText] = match;
  const pullRequestNumber = Number.parseInt(numberText ?? "", 10);

  if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber <= 0) {
    throw new Error(`Invalid pull request number in URL: ${url}`);
  }

  return { repositoryFullName: `${owner ?? ""}/${repo ?? ""}`, pullRequestNumber };
}

// Mirror the webhook path's repo scoping: an empty allowlist is repo-agnostic (allow any repo
// the GitHub App is installed on); a non-empty allowlist permits only the listed repos. The
// manual trigger must honor this so it cannot fetch/clone/run an agent against an out-of-scope
// repo with the same GitHub App credentials.
export function isRepositoryAllowed(allowlist: readonly string[], repositoryFullName: string): boolean {
  return allowlist.length === 0 || allowlist.includes(repositoryFullName);
}

export interface BuildReviewEventInput {
  readonly deliveryId: string;
  readonly action: PullRequestWebhookAction;
  readonly repositoryFullName: string;
  readonly pullRequestNumber: number;
  readonly details: GitHubPullRequestDetails;
  readonly changedPaths: readonly string[];
}

export function buildPullRequestReviewEvent(input: BuildReviewEventInput): PullRequestWebhookEvent {
  return {
    deliveryId: input.deliveryId,
    action: input.action,
    repositoryUrl: input.details.repositoryUrl,
    repositoryFullName: input.repositoryFullName,
    pullRequestNumber: input.pullRequestNumber,
    baseBranch: input.details.baseBranch,
    headBranch: input.details.headBranch,
    headSha: input.details.headSha,
    isDraft: input.details.isDraft,
    isClosed: input.details.isClosed,
    isFork: input.details.isFork,
    changedPaths: input.changedPaths
  };
}

export interface TriggerReviewOptions {
  readonly action?: PullRequestWebhookAction;
  // When true (default) any prior review state for this (repo, PR, head SHA) is cleared first
  // so the same commit can be re-reviewed on demand instead of being deduplicated away.
  readonly force?: boolean;
  readonly deliveryId?: string;
}

export interface TriggerReviewDependencies {
  readonly metadataProvider: Pick<PullRequestMetadataProvider, "getPullRequestDetails" | "listChangedPaths">;
  readonly reviewPorts: ReviewServerPorts;
  readonly resetReview: (key: ReviewStateKey) => void;
  readonly runReview?: (event: PullRequestWebhookEvent, ports: ReviewServerPorts) => Promise<ReviewRunResult>;
}

export async function triggerPullRequestReview(
  deps: TriggerReviewDependencies,
  target: ParsedPullRequestUrl,
  options: TriggerReviewOptions = {}
): Promise<ReviewRunResult> {
  const action = options.action ?? "synchronize";
  const force = options.force ?? true;
  const deliveryId = options.deliveryId ?? `manual-${randomUUID()}`;
  const runReview = deps.runReview ?? runEnsembleReview;

  const [details, changedPaths] = await Promise.all([
    deps.metadataProvider.getPullRequestDetails(target),
    deps.metadataProvider.listChangedPaths(target)
  ]);

  const event = buildPullRequestReviewEvent({
    deliveryId,
    action,
    repositoryFullName: target.repositoryFullName,
    pullRequestNumber: target.pullRequestNumber,
    details,
    changedPaths
  });

  if (force) {
    deps.resetReview({
      repositoryFullName: target.repositoryFullName,
      pullRequestNumber: target.pullRequestNumber,
      headSha: details.headSha
    });
  }

  return runReview(event, deps.reviewPorts);
}

export interface ManualReviewTriggerOptions {
  readonly privateKeyPem?: string;
  readonly githubFetch?: GitHubFetch;
  readonly commandRunner?: CommandRunner;
  readonly modelEgressEnforcer?: ModelEgressEnforcer;
  readonly baseEnv?: ConfigEnvSource;
}

export interface ManualReviewTrigger {
  triggerByUrl(url: string, options?: TriggerReviewOptions): Promise<ReviewRunResult>;
  close(): void;
}

export function createManualReviewTrigger(
  config: Config,
  options: ManualReviewTriggerOptions = {}
): ManualReviewTrigger {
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
  const metadataProvider = createGitHubPullRequestMetadataProvider({ tokenProvider, client: githubClient });
  const publisher = createGitHubReviewPublisher({ tokenProvider, client: githubClient });
  const stateStore = createSqliteReviewStateStore({ databasePath: config.server.databasePath });
  const workspace = createGitWorkspaceAdapter({ workspaceRoot: config.server.workspaceRoot, commandRunner });
  const egressGuard = createRuntimeModelEgressGuard(config, options.modelEgressEnforcer);
  const orchestrator = createClaudeCodeOrchestratorAdapter({
    command: config.orchestrator.command,
    commandRunner,
    egressGuard,
    baseEnv,
    idleTimeoutMs: config.orchestrator.idleTimeoutMs
  });
  const reviewPorts: ReviewServerPorts = { stateStore, workspace, orchestrator, publisher };

  return {
    async triggerByUrl(url, triggerOptions) {
      const target = parsePullRequestUrl(url);

      if (!isRepositoryAllowed(config.repoAllowlist, target.repositoryFullName)) {
        throw new Error(`Repository ${target.repositoryFullName} is not permitted by REVIEW_REPO_ALLOWLIST`);
      }

      return triggerPullRequestReview(
        { metadataProvider, reviewPorts, resetReview: (key) => stateStore.resetReview(key) },
        target,
        triggerOptions
      );
    },
    close() {
      stateStore.close();
    }
  };
}

export async function runReviewPrCli(args: readonly string[]): Promise<number> {
  const url = args[0];

  if (url === undefined || url.trim().length === 0) {
    log("usage: npm run review:pr -- <github-pull-request-url>", { level: "error" });
    return 1;
  }

  let target: ParsedPullRequestUrl;
  try {
    target = parsePullRequestUrl(url);
  } catch (error) {
    log("review:pr invalid url", {
      level: "error",
      metadata: { url, message: error instanceof Error ? error.message : "unknown error" }
    });
    return 1;
  }

  const loaded = loadConfig();
  if (loaded.ok === false) {
    const summary = summarizeConfigFailure(loaded);
    log("review:pr config failed", {
      level: "error",
      metadata: { missingKeys: summary.missingKeys, invalidKeys: summary.invalidKeys }
    });
    return 1;
  }

  if (!isRepositoryAllowed(loaded.config.repoAllowlist, target.repositoryFullName)) {
    log("review:pr repository not permitted by REVIEW_REPO_ALLOWLIST", {
      level: "error",
      metadata: { repositoryFullName: target.repositoryFullName, allowlist: loaded.config.repoAllowlist }
    });
    return 1;
  }

  const trigger = createManualReviewTrigger(loaded.config);

  try {
    log("review:pr dispatching", {
      level: "info",
      metadata: { repositoryFullName: target.repositoryFullName, pullRequestNumber: target.pullRequestNumber }
    });
    const result = await trigger.triggerByUrl(url);
    log("review:pr completed", { level: "info", metadata: { ...result } });
    return result.status === "failed" ? 1 : 0;
  } finally {
    trigger.close();
  }
}
