import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OrchestratedReviewResult } from "../../../app/runEnsembleReview.js";
import type { PullRequestReviewContext } from "../../../domain/review/pullRequestReviewContext.js";
import type { ModelEgressGuard, ModelEgressSession } from "../../network/modelEgressGuard.js";
import type { CommandInvocation, CommandRunner } from "../../workspace/commandRunner.js";
import {
  createClaudeCodeOrchestratorAdapter,
  orchestratorOutputEndMarker,
  orchestratorOutputStartMarker
} from "../claudeCodeOrchestratorAdapter.js";

const context: PullRequestReviewContext = {
  repositoryUrl: "https://github.com/kei781/sql-agent.git",
  repositoryFullName: "kei781/sql-agent",
  pullRequestNumber: 42,
  baseBranch: "main",
  headBranch: "feature/sql-guard",
  headSha: "abc123",
  localWorkspacePath: "/tmp/sql-agent-pr-42"
};

const reviewResult: OrchestratedReviewResult = {
  reviewerAgentIds: ["reviewer-claude-code", "reviewer-codex"],
  candidateFindings: [
    {
      id: "sql-limit-bypass",
      fingerprint: "security:sql-limit-bypass:src/query.ts",
      reviewerAgentId: "reviewer-claude-code",
      title: "LIMIT can be bypassed",
      description: "The query path accepts model SQL without enforcing the default LIMIT.",
      severity: "blocker",
      evidence: [
        {
          filePath: "src/query.ts",
          lineStart: 12,
          lineEnd: 18,
          observedInLocalCheckout: true
        }
      ]
    }
  ],
  corroboratingAgentIdsByFindingId: {
    "sql-limit-bypass": ["reviewer-codex"]
  }
};

function createMarkedReviewText(result: unknown): string {
  return [
    "diagnostic output before the result",
    orchestratorOutputStartMarker,
    JSON.stringify(result),
    orchestratorOutputEndMarker,
    "diagnostic output after the result"
  ].join("\n");
}

function createJsonOutput(result: unknown): string {
  // Emulates `claude --print --output-format stream-json --verbose`: one JSON event per line,
  // with the final answer text carried in the terminating result event.
  return [
    JSON.stringify({ type: "system", subtype: "init", session_id: "test-session" }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "reviewing" }] } }),
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: createMarkedReviewText(result) })
  ].join("\n");
}

function createGuard(
  calls: string[],
  env: Readonly<Record<string, string>> = {},
  commandWrapper?: ModelEgressSession["commandWrapper"]
): ModelEgressGuard {
  return {
    async enter(): Promise<ModelEgressSession> {
      calls.push("enter-egress");
      return {
        env,
        ...(commandWrapper === undefined ? {} : { commandWrapper }),
        async dispose() {
          calls.push("dispose-egress");
        }
      };
    }
  };
}

describe("createClaudeCodeOrchestratorAdapter", () => {
  it("runs Claude Code inside a guarded replace-env session and parses structured review output", async () => {
    const calls: string[] = [];
    const commands: CommandInvocation[] = [];
    const commandRunner: CommandRunner = {
      async run(command) {
        calls.push("run-command");
        commands.push(command);
        return {
          exitCode: 0,
          stdout: createJsonOutput(reviewResult),
          stderr: ""
        };
      }
    };
    const adapter = createClaudeCodeOrchestratorAdapter({
      command: "claude",
      commandArgs: ["--print"],
      idleTimeoutMs: 9_000,
      commandRunner,
      egressGuard: createGuard(calls, { MODEL_EGRESS_POLICY_ID: "policy-1" }),
      executionCwd: "/tmp/review-server-safe-cwd",
      baseEnv: {
        PATH: "path-value",
        HOME: "/home/reviewer",
        USER: "reviewer",
        LOGNAME: "reviewer",
        LANG: "ko_KR.UTF-8",
        LC_ALL: "ko_KR.UTF-8",
        TMPDIR: "/tmp/session/",
        TERM: "xterm-256color",
        GITHUB_TOKEN: "github-token",
        GITHUB_WEBHOOK_SECRET: "webhook-secret",
        REVIEW_SERVER_DATABASE_PATH: "/server/state.sqlite",
        CLAUDE_CODE_COMMAND: "claude"
      }
    });

    const result = await adapter.runIndependentReviews(context);

    assert.deepEqual(result, reviewResult);
    assert.deepEqual(calls, ["enter-egress", "run-command", "dispose-egress"]);
    assert.equal(commands.length, 1);

    const command = commands[0];
    assert.equal(command?.executable, "claude");
    assert.equal(command?.cwd, "/tmp/review-server-safe-cwd");
    assert.equal(command?.idleTimeoutMs, 9_000);
    assert.equal(command?.envMode, "replace");
    assert.deepEqual(command?.env, {
      PATH: "path-value",
      HOME: "/home/reviewer",
      USER: "reviewer",
      LOGNAME: "reviewer",
      LANG: "ko_KR.UTF-8",
      LC_ALL: "ko_KR.UTF-8",
      TMPDIR: "/tmp/session/",
      TERM: "xterm-256color",
      MODEL_EGRESS_POLICY_ID: "policy-1"
    });
    assert.deepEqual(command?.args.slice(0, 1), ["--print"]);
    // The harness prompt is delivered on stdin as a stream-json user message, not as an arg.
    assert.match(command?.stdin ?? "", /"type":"user"/u);
    assert.match(command?.stdin ?? "", /Orchestrator Harness/);
    assert.match(command?.stdin ?? "", /AI_REVIEW_RESULT_JSON_START/);
    assert.match(command?.stdin ?? "", /Local workspace path: \/tmp\/sql-agent-pr-42/u);
  });

  it("runs the agent command through the egress wrapper when the guard provides one", async () => {
    const commands: CommandInvocation[] = [];
    const adapter = createClaudeCodeOrchestratorAdapter({
      command: "claude",
      commandArgs: ["--print"],
      commandRunner: {
        async run(command) {
          commands.push(command);
          return { exitCode: 0, stdout: createJsonOutput(reviewResult), stderr: "" };
        }
      },
      egressGuard: createGuard(
        [],
        { MODEL_EGRESS_ALLOWLIST: "provider-host-1.example,provider-host-2.example" },
        { executable: "egress-wrapper", args: ["--strict", "--"] }
      )
    });

    await adapter.runIndependentReviews(context);

    assert.equal(commands[0]?.executable, "egress-wrapper");
    assert.deepEqual(commands[0]?.args.slice(0, 4), ["--strict", "--", "claude", "--print"]);
    assert.match(commands[0]?.stdin ?? "", /Orchestrator Harness/u);
  });

  it("does not default the agent process cwd to the PR-controlled checkout", async () => {
    const commands: CommandInvocation[] = [];
    const adapter = createClaudeCodeOrchestratorAdapter({
      command: "claude",
      commandRunner: {
        async run(command) {
          commands.push(command);
          return { exitCode: 0, stdout: createJsonOutput(reviewResult), stderr: "" };
        }
      },
      egressGuard: createGuard([])
    });

    await adapter.runIndependentReviews(context);

    assert.equal(commands[0]?.cwd, undefined);
    assert.match(commands[0]?.stdin ?? "", /Local workspace path: \/tmp\/sql-agent-pr-42/u);
  });

  it("defaults to the stream-json protocol (stdin prompt + streaming output) for the idle timeout", async () => {
    const commands: CommandInvocation[] = [];
    const adapter = createClaudeCodeOrchestratorAdapter({
      command: "claude",
      commandRunner: {
        async run(command) {
          commands.push(command);
          return { exitCode: 0, stdout: createJsonOutput(reviewResult), stderr: "" };
        }
      },
      egressGuard: createGuard([])
    });

    await adapter.runIndependentReviews(context);

    assert.deepEqual(commands[0]?.args, [
      "--print",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose"
    ]);
    assert.match(commands[0]?.stdin ?? "", /"type":"user"/u);
    assert.match(commands[0]?.stdin ?? "", /Orchestrator Harness/u);
  });

  it("recovers review JSON when the model wraps it in a markdown code fence", async () => {
    const fencedMarkedText = [
      "Here is the structured result:",
      orchestratorOutputStartMarker,
      "```json",
      JSON.stringify(reviewResult),
      "```",
      orchestratorOutputEndMarker
    ].join("\n");
    const stdout = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "test-session" }),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: fencedMarkedText })
    ].join("\n");
    const adapter = createClaudeCodeOrchestratorAdapter({
      command: "claude",
      commandRunner: {
        async run() {
          return { exitCode: 0, stdout, stderr: "" };
        }
      },
      egressGuard: createGuard([])
    });

    assert.deepEqual(await adapter.runIndependentReviews(context), reviewResult);
  });

  it("normalizes common reviewerAgentId and severity variants", async () => {
    const variantResult = {
      reviewerAgentIds: ["claude-code", "codex"],
      candidateFindings: [
        {
          id: "f1",
          fingerprint: "fp1",
          reviewerAgentId: "Claude Code",
          title: "t",
          description: "d",
          severity: "HIGH",
          evidence: [{ filePath: "src/a.ts", lineStart: 1, observedInLocalCheckout: true }]
        },
        {
          id: "f2",
          fingerprint: "fp2",
          reviewerAgentId: "codex",
          title: "t2",
          description: "d2",
          severity: "nit",
          evidence: [{ filePath: "src/b.ts", lineStart: 2, observedInLocalCheckout: true }]
        }
      ],
      corroboratingAgentIdsByFindingId: { f1: ["codex"] }
    };
    const adapter = createClaudeCodeOrchestratorAdapter({
      command: "claude",
      commandRunner: {
        async run() {
          return { exitCode: 0, stdout: createJsonOutput(variantResult), stderr: "" };
        }
      },
      egressGuard: createGuard([])
    });

    const result = await adapter.runIndependentReviews(context);

    assert.equal(result.candidateFindings[0]?.reviewerAgentId, "reviewer-claude-code");
    assert.equal(result.candidateFindings[0]?.severity, "blocker");
    assert.equal(result.candidateFindings[1]?.reviewerAgentId, "reviewer-codex");
    assert.equal(result.candidateFindings[1]?.severity, "suggestion");
  });

  it("rejects an unsupported reviewerAgentId and reports the offending value", async () => {
    const badResult = {
      reviewerAgentIds: ["reviewer-claude-code"],
      candidateFindings: [
        {
          id: "f1",
          fingerprint: "fp1",
          reviewerAgentId: "gpt-4",
          title: "t",
          description: "d",
          severity: "blocker",
          evidence: [{ filePath: "src/a.ts", lineStart: 1, observedInLocalCheckout: true }]
        }
      ],
      corroboratingAgentIdsByFindingId: {}
    };
    const adapter = createClaudeCodeOrchestratorAdapter({
      command: "claude",
      commandRunner: {
        async run() {
          return { exitCode: 0, stdout: createJsonOutput(badResult), stderr: "" };
        }
      },
      egressGuard: createGuard([])
    });

    await assert.rejects(
      () => adapter.runIndependentReviews(context),
      /reviewerAgentId is not supported \("gpt-4"\)/u
    );
  });

  it("rejects an ambiguous severity instead of silently downgrading it (fail-closed)", async () => {
    const ambiguousSeverity = {
      reviewerAgentIds: ["reviewer-claude-code"],
      candidateFindings: [
        {
          id: "f1",
          fingerprint: "fp1",
          reviewerAgentId: "reviewer-claude-code",
          title: "t",
          description: "d",
          severity: "medium",
          evidence: [{ filePath: "src/a.ts", lineStart: 1, observedInLocalCheckout: true }]
        }
      ],
      corroboratingAgentIdsByFindingId: {}
    };
    const adapter = createClaudeCodeOrchestratorAdapter({
      command: "claude",
      commandRunner: {
        async run() {
          return { exitCode: 0, stdout: createJsonOutput(ambiguousSeverity), stderr: "" };
        }
      },
      egressGuard: createGuard([])
    });

    await assert.rejects(
      () => adapter.runIndependentReviews(context),
      /severity is not supported \("medium"\)/u
    );
  });

  it("rejects stream output with no terminating result event", async () => {
    const adapter = createClaudeCodeOrchestratorAdapter({
      command: "claude",
      commandRunner: {
        async run() {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ type: "system", subtype: "init", session_id: "test-session" }),
            stderr: ""
          };
        }
      },
      egressGuard: createGuard([])
    });

    await assert.rejects(() => adapter.runIndependentReviews(context), /Invalid orchestrator review result/u);
  });

  it("rejects a stream-json result event that reports an error", async () => {
    const adapter = createClaudeCodeOrchestratorAdapter({
      command: "claude",
      commandRunner: {
        async run() {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true }),
            stderr: ""
          };
        }
      },
      egressGuard: createGuard([])
    });

    await assert.rejects(() => adapter.runIndependentReviews(context), /agent run reported an error result/u);
  });

  it("does not run Claude Code when the egress guard fails closed", async () => {
    let commandRunCount = 0;
    const adapter = createClaudeCodeOrchestratorAdapter({
      command: "claude",
      commandRunner: {
        async run() {
          commandRunCount += 1;
          return { exitCode: 0, stdout: createJsonOutput(reviewResult), stderr: "" };
        }
      },
      egressGuard: {
        async enter() {
          throw new Error("egress policy missing");
        }
      }
    });

    await assert.rejects(() => adapter.runIndependentReviews(context), /egress policy missing/);
    assert.equal(commandRunCount, 0);
  });

  it("disposes the egress session and sanitizes command failures", async () => {
    const calls: string[] = [];
    const adapter = createClaudeCodeOrchestratorAdapter({
      command: "claude",
      commandRunner: {
        async run() {
          calls.push("run-command");
          return {
            exitCode: 2,
            stdout: "",
            stderr: "failed with secret-token"
          };
        }
      },
      egressGuard: createGuard(calls),
      baseEnv: {
        PATH: "path-value",
        GITHUB_TOKEN: "secret-token"
      }
    });

    await assert.rejects(
      () => adapter.runIndependentReviews(context),
      (error) => error instanceof Error && /Claude Code orchestrator command failed/u.test(error.message) && !error.message.includes("secret-token")
    );
    assert.deepEqual(calls, ["enter-egress", "run-command", "dispose-egress"]);
  });

  it("rejects output that is missing valid structured review JSON", async () => {
    const adapter = createClaudeCodeOrchestratorAdapter({
      command: "claude",
      commandRunner: {
        async run() {
          return {
            exitCode: 0,
            stdout: createJsonOutput({ reviewerAgentIds: ["reviewer-claude-code"], candidateFindings: [{}] }),
            stderr: ""
          };
        }
      },
      egressGuard: createGuard([])
    });

    await assert.rejects(() => adapter.runIndependentReviews(context), /Invalid orchestrator review result/u);
  });
});
