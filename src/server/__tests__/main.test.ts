import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  orchestratorOutputEndMarker,
  orchestratorOutputStartMarker
} from "../../adapters/orchestrator/claudeCodeOrchestratorAdapter.js";
import type { CommandInvocation, CommandRunner } from "../../adapters/workspace/commandRunner.js";
import type { Config } from "../../shared/config.js";
import { resetLogSink, setLogSink } from "../../shared/log.js";
import type { RecognizedWebhookHandlerInput } from "../httpServer.js";
import {
  closeReviewServer,
  createRuntimeServer,
  createRuntimeWebhookDispatcher,
  runRuntimeAuthPreflight,
  type RuntimeWebhookDispatcher,
  summarizeConfigFailure
} from "../main.js";

const servers: Server[] = [];
const tempDirs: string[] = [];
const dispatchers: RuntimeWebhookDispatcher[] = [];

afterEach(async () => {
  resetLogSink();
  for (const dispatcher of dispatchers.splice(0)) {
    dispatcher.close();
  }
  await Promise.all(servers.splice(0).map((server) => closeReviewServer(server)));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("review server runtime main", () => {
  it("wires runtime config into the HTTP server", async () => {
    setLogSink(() => undefined);
    const config = baseConfig({ repoAllowlist: ["kei781/sql-agent"] });
    const server = createRuntimeServer(config);
    const { baseUrl } = await listen(server);
    const body = JSON.stringify({ action: "opened", repository: { full_name: "kei781/sql-agent" } });

    const response = await fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: signedHeaders(config.github.webhookSecret, "pull_request", "delivery-main-1", body),
      body
    });

    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), {
      status: "accepted",
      eventName: "pull_request",
      action: "opened",
      deliveryId: "delivery-main-1",
      repositoryFullName: "kei781/sql-agent"
    });
  });

  it("wires recognized webhook deliveries to a supplied runtime dispatcher", async () => {
    setLogSink(() => undefined);
    const config = baseConfig({ repoAllowlist: ["kei781/sql-agent"] });
    const recognized: RecognizedWebhookHandlerInput[] = [];
    const server = createRuntimeServer(config, {
      onRecognizedWebhook(input) {
        recognized.push(input);
      }
    });
    const { baseUrl } = await listen(server);
    const payload = { action: "opened", repository: { full_name: "kei781/sql-agent" } };
    const body = JSON.stringify(payload);

    const response = await fetch(`${baseUrl}/webhooks/github`, {
      method: "POST",
      headers: signedHeaders(config.github.webhookSecret, "pull_request", "delivery-main-dispatch", body),
      body
    });

    assert.equal(response.status, 202);
    await waitFor(() => recognized.length === 1);
    assert.deepEqual(recognized, [
      {
        delivery: {
          deliveryId: "delivery-main-dispatch",
          eventName: "pull_request",
          action: "opened",
          repositoryFullName: "kei781/sql-agent"
        },
        payload
      }
    ]);
  });

  it("builds a concrete runtime dispatcher that publishes a review for recognized pull request webhooks", async () => {
    setLogSink(() => undefined);
    const tempDir = await createTempDir();
    const headSha = "a".repeat(40);
    const config = baseConfig({
      server: {
        host: "127.0.0.1",
        port: 0,
        databasePath: path.join(tempDir, "state.sqlite"),
        workspaceRoot: path.join(tempDir, "workspaces")
      }
    });
    const fetchCalls: { readonly url: string; readonly init: RequestInit }[] = [];
    const commands: CommandInvocation[] = [];
    const dispatcher = createRuntimeWebhookDispatcher(config, {
      privateKeyPem: createPrivateKeyPem(),
      githubFetch: async (url, init) => {
        fetchCalls.push({ url, init });
        return githubResponse(url, init);
      },
      commandRunner: createRuntimeCommandRunner(commands),
      baseEnv: {
        PATH: "/usr/bin",
        HOME: "/tmp/reviewer",
        GITHUB_TOKEN: "must-not-reach-agent"
      }
    });
    dispatchers.push(dispatcher);

    const result = await dispatcher({
      delivery: {
        deliveryId: "delivery-runtime-review",
        eventName: "pull_request",
        action: "opened",
        repositoryFullName: "kei781/agent-common-repo"
      },
      payload: pullRequestPayload({ headSha })
    });

    if (result.status !== "dispatched") {
      assert.fail(`Expected dispatched result, received ${result.status}`);
    }

    assert.equal(result.useCase, "pull-request-review");
    assert.equal(result.result.status, "published");
    assert.deepEqual(commands.map((command) => command.executable), ["git", "git", "git", "claude"]);
    const agentCommand = commands[3];
    assert.deepEqual(agentCommand?.args.slice(0, 1), ["--print"]);
    assert.deepEqual(agentCommand?.env, {
      PATH: "/usr/bin",
      HOME: "/tmp/reviewer",
      MODEL_EGRESS_POLICY_MODE: "trusted-local-cli"
    });

    const reviewPost = fetchCalls.find((call) => new URL(call.url).pathname.endsWith("/pulls/5/reviews"));
    assert.ok(reviewPost);
    const reviewBody = JSON.parse(String(reviewPost.init.body)) as {
      readonly event: string;
      readonly body: string;
      readonly comments: readonly unknown[];
    };
    assert.equal(reviewBody.event, "COMMENT");
    assert.match(reviewBody.body, /Merge signal: PASS/u);
    assert.match(reviewBody.body, new RegExp(`Reviewed SHA: ${headSha}`, "u"));
    assert.deepEqual(reviewBody.comments, []);
  });

  it("summarizes config failures without leaking config values", () => {
    const summary = summarizeConfigFailure({
      ok: false,
      missingKeys: ["GITHUB_WEBHOOK_SECRET"],
      invalidValues: [{ key: "MODEL_EGRESS_ALLOWLIST", reason: "must list at least one allowed egress host" }]
    });

    assert.deepEqual(summary, {
      missingKeys: ["GITHUB_WEBHOOK_SECRET"],
      invalidKeys: ["MODEL_EGRESS_ALLOWLIST"]
    });
    assert.doesNotMatch(JSON.stringify(summary), /secret-value|api\.openai\.com/u);
  });

  it("runs claude and codex auth preflight with the scrubbed agent environment", async () => {
    const commands: CommandInvocation[] = [];

    await runRuntimeAuthPreflight(baseConfig(), {
      baseEnv: {
        PATH: "/usr/bin",
        HOME: "/tmp/reviewer",
        USER: "reviewer",
        LOGNAME: "reviewer",
        LANG: "ko_KR.UTF-8",
        LC_ALL: "ko_KR.UTF-8",
        TMPDIR: "/tmp/session/",
        GITHUB_TOKEN: "must-not-reach-agent"
      },
      commandRunner: {
        async run(command) {
          commands.push(command);

          if (command.executable === "claude") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }),
              stderr: ""
            };
          }

          assert.equal(command.executable, "codex");
          return {
            exitCode: 0,
            stdout: "",
            stderr: "Logged in using ChatGPT"
          };
        }
      }
    });

    assert.deepEqual(
      commands.map((command) => ({ executable: command.executable, args: command.args })),
      [
        { executable: "claude", args: ["auth", "status"] },
        { executable: "codex", args: ["login", "status"] }
      ]
    );
    assert.deepEqual(commands[0]?.env, {
      PATH: "/usr/bin",
      HOME: "/tmp/reviewer",
      USER: "reviewer",
      LOGNAME: "reviewer",
      LANG: "ko_KR.UTF-8",
      LC_ALL: "ko_KR.UTF-8",
      TMPDIR: "/tmp/session/"
    });
    assert.deepEqual(commands[1]?.env, commands[0]?.env);
    assert.equal(commands[0]?.envMode, "replace");
    assert.equal(commands[1]?.envMode, "replace");
  });

  it("fails fast when claude auth preflight reports logged out", async () => {
    await assert.rejects(
      () =>
        runRuntimeAuthPreflight(baseConfig(), {
          commandRunner: {
            async run(command) {
              if (command.executable === "claude") {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ loggedIn: false, authMethod: "none", email: "reviewer@example.com" }),
                stderr: ""
              };
            }

              return {
                exitCode: 0,
                stdout: "",
                stderr: "Logged in using ChatGPT"
              };
            }
          }
        }),
      /Claude auth preflight failed: claude is not logged in: \{"loggedIn":false,"authMethod":"none","email":"reviewer@example\.com"\}/u
    );
  });

  it("fails fast when codex auth preflight reports logged out", async () => {
    await assert.rejects(
      () =>
        runRuntimeAuthPreflight(baseConfig(), {
          commandRunner: {
            async run(command) {
              if (command.executable === "claude") {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }),
                  stderr: ""
                };
              }

              return {
                exitCode: 0,
                stdout: "Not logged in",
                stderr: "credential store unavailable",
              };
            }
          }
        }),
      /Codex auth preflight failed: codex is not logged in: credential store unavailable\nNot logged in/u
    );
  });

  it("accepts codex auth success when the CLI prints login state to stderr", async () => {
    const commands: CommandInvocation[] = [];

    await runRuntimeAuthPreflight(baseConfig(), {
      commandRunner: {
        async run(command) {
          commands.push(command);

          if (command.executable === "claude") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }),
              stderr: ""
            };
          }

          return {
            exitCode: 0,
            stdout: "",
            stderr: "WARNING: proceeding, even though we could not update PATH: Operation not permitted (os error 1)\nLogged in using ChatGPT\n"
          };
        }
      }
    });

    assert.deepEqual(
      commands.map((command) => ({ executable: command.executable, args: command.args })),
      [
        { executable: "claude", args: ["auth", "status"] },
        { executable: "codex", args: ["login", "status"] }
      ]
    );
  });

  it("does not treat unrelated stderr text containing logged-in phrases as a success signal", async () => {
    await assert.rejects(
      () =>
        runRuntimeAuthPreflight(baseConfig(), {
          commandRunner: {
            async run(command) {
              if (command.executable === "claude") {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }),
                  stderr: ""
                };
              }

              return {
                exitCode: 0,
                stdout: "",
                stderr: "audit: user was logged in 2 hours ago"
              };
            }
          }
        }),
      /Codex auth preflight failed: codex is not logged in: audit: user was logged in 2 hours ago/u
    );
  });

  it("surfaces codex auth status output when the command exits non-zero", async () => {
    await assert.rejects(
      () =>
        runRuntimeAuthPreflight(baseConfig(), {
          commandRunner: {
            async run(command) {
              if (command.executable === "claude") {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }),
                  stderr: ""
                };
              }

              return {
                exitCode: 1,
                stdout: "Not logged in",
                stderr: ""
              };
            }
          }
        }),
      /Codex auth preflight failed with exit code 1: Not logged in/u
    );
  });

  it("closes the runtime server gracefully", async () => {
    const server = createRuntimeServer(baseConfig());
    await listen(server);

    await closeReviewServer(server);

    assert.equal(server.listening, false);
  });
});

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    server: {
      host: "127.0.0.1",
      port: 0,
      databasePath: ".data/review-server.sqlite",
      workspaceRoot: ".workspaces"
    },
    github: {
      appId: "123456",
      privateKeyPath: "/run/secrets/github-app.private-key.pem",
      webhookSecret: "test-webhook-secret"
    },
    orchestrator: {
      command: "claude",
      authMode: "local-oauth",
      idleTimeoutMs: 300000
    },
    modelEgress: { mode: "trusted-local-cli" },
    repoAllowlist: [],
    policy: {
      labels: {
        humanReview: "needs-human-review",
        securitySensitive: "security-sensitive",
        doNotMerge: "do-not-merge"
      },
      trustedReviewers: ["claude[bot]", "claude-code[bot]"],
      riskyPathPatterns: [".github/workflows/**"]
    },
    ...overrides
  };
}

function createPrivateKeyPem(): string {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "code-reviewer-agent-main-test-"));
  tempDirs.push(dir);
  return dir;
}

async function listen(server: Server): Promise<{ readonly baseUrl: string }> {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();

  assert.ok(address !== null && typeof address === "object");

  return { baseUrl: `http://127.0.0.1:${address.port}` };
}

function signedHeaders(secret: string, eventName: string, deliveryId: string, body: string): HeadersInit {
  return {
    "Content-Type": "application/json",
    "X-GitHub-Delivery": deliveryId,
    "X-GitHub-Event": eventName,
    "X-Hub-Signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`
  };
}

function createRuntimeCommandRunner(commands: CommandInvocation[]): CommandRunner {
  return {
    async run(command) {
      commands.push(command);

      if (command.executable === "claude") {
        return {
          exitCode: 0,
          stdout: [
            orchestratorOutputStartMarker,
            JSON.stringify({
              reviewerAgentIds: ["reviewer-claude-code", "reviewer-codex"],
              candidateFindings: [],
              corroboratingAgentIdsByFindingId: {}
            }),
            orchestratorOutputEndMarker
          ].join("\n"),
          stderr: ""
        };
      }

      return { exitCode: 0, stdout: "", stderr: "" };
    }
  };
}

function githubResponse(url: string, init: RequestInit): Response {
  const parsed = new URL(url);
  const route = `${init.method ?? "GET"} ${parsed.pathname}${parsed.search}`;

  if (route === "GET /repos/kei781/agent-common-repo/installation") {
    return jsonResponse({ id: 123456 });
  }

  if (route === "POST /app/installations/123456/access_tokens") {
    return jsonResponse({
      token: "installation-token",
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString()
    });
  }

  if (route === "GET /repos/kei781/agent-common-repo/pulls/5/files?per_page=100&page=1") {
    return jsonResponse([{ filename: "src/index.ts" }]);
  }

  if (route === "POST /repos/kei781/agent-common-repo/pulls/5/reviews") {
    return jsonResponse({ id: 9001 });
  }

  return new Response(`Unexpected GitHub route: ${route}`, { status: 500 });
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function pullRequestPayload(input: { readonly headSha: string }): Record<string, unknown> {
  return {
    action: "opened",
    repository: {
      full_name: "kei781/agent-common-repo",
      clone_url: "https://github.com/kei781/agent-common-repo.git"
    },
    pull_request: {
      number: 5,
      state: "open",
      draft: false,
      base: {
        ref: "main",
        repo: { full_name: "kei781/agent-common-repo" }
      },
      head: {
        ref: "codex/noh-17-esm-only-toolchain",
        sha: input.headSha,
        repo: {
          full_name: "kei781/agent-common-repo",
          fork: false
        }
      }
    }
  };
}

function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    const poll = (): void => {
      if (predicate()) {
        resolve();
        return;
      }

      if (Date.now() - startedAt > timeoutMs) {
        reject(new Error("Timed out waiting for predicate"));
        return;
      }

      setTimeout(poll, 5);
    };

    poll();
  });
}
