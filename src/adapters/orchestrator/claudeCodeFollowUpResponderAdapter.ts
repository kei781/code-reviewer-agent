import {
  buildFollowUpResponderHarness,
  followUpResponseOutputEndMarker,
  followUpResponseOutputStartMarker
} from "../../agents/followUpResponderHarness.js";
import type {
  FollowUpResponderPort,
  FollowUpResponse,
  FollowUpResponseRequest
} from "../../app/respondToReviewerMention.js";
import type { MergeSignal } from "../../domain/review/reviewSignal.js";
import { getProcessEnvironment, type ConfigEnvSource } from "../../shared/config.js";
import { log } from "../../shared/log.js";
import type { ModelEgressGuard } from "../network/modelEgressGuard.js";
import type { CommandInvocation, CommandRunner } from "../workspace/commandRunner.js";
import { buildAgentEnvironment, isSecretEnvironmentKey } from "./agentEnvironment.js";
import {
  buildClaudeStreamUserMessage,
  extractClaudeStreamResultText,
  parseJsonObjectFromText
} from "./claudeStreamOutput.js";

export {
  followUpResponseOutputEndMarker,
  followUpResponseOutputStartMarker
} from "../../agents/followUpResponderHarness.js";

export interface ClaudeCodeFollowUpResponderAdapterOptions {
  readonly command: string;
  readonly commandArgs?: readonly string[];
  readonly commandRunner: CommandRunner;
  readonly egressGuard: ModelEgressGuard;
  readonly baseEnv?: ConfigEnvSource;
  readonly executionCwd?: string;
  readonly idleTimeoutMs?: number;
}

// Drive the agent over the stream-json protocol (see claudeStreamOutput): the prompt is
// delivered on stdin as a stream-json user message and Claude Code emits incremental JSONL
// events while it works. `--output-format stream-json` requires `--verbose`. The steady
// event stream keeps the command runner's idle timeout from tripping on a healthy session.
const defaultClaudeCodeArgs = [
  "--print",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose"
] as const;

export function createClaudeCodeFollowUpResponderAdapter(
  options: ClaudeCodeFollowUpResponderAdapterOptions
): FollowUpResponderPort {
  const baseEnv = options.baseEnv ?? getProcessEnvironment();
  const commandArgs = options.commandArgs ?? defaultClaudeCodeArgs;

  return {
    async generateFollowUpResponse(request) {
      const session = await options.egressGuard.enter();
      const sessionEnv = { ...baseEnv, ...session.env };
      let hasPrimaryError = false;

      try {
        const result = await options.commandRunner.run(applyEgressCommandWrapper(session, {
          executable: options.command,
          args: [...commandArgs],
          stdin: buildClaudeStreamUserMessage(buildFollowUpResponderHarness(request)),
          env: buildAgentEnvironment(baseEnv, session.env),
          envMode: "replace",
          ...(options.executionCwd === undefined ? {} : { cwd: options.executionCwd }),
          ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs })
        }));

        if (result.exitCode !== 0) {
          throw new Error(
            `Claude Code follow-up responder command failed with exit code ${result.exitCode}: ${sanitizeForAgentError(
              `${result.stderr}\n${result.stdout}`.trim(),
              sessionEnv
            )}`
          );
        }

        return parseFollowUpResponseOutput(result.stdout, request);
      } catch (error) {
        hasPrimaryError = true;
        throw error;
      } finally {
        await disposeEgressSession({
          session,
          hasPrimaryError,
          env: sessionEnv
        });
      }
    }
  };
}

function applyEgressCommandWrapper(
  session: { readonly commandWrapper?: { readonly executable: string; readonly args: readonly string[] } },
  command: CommandInvocation
): CommandInvocation {
  if (session.commandWrapper === undefined) {
    return command;
  }

  return {
    ...command,
    executable: session.commandWrapper.executable,
    args: [...session.commandWrapper.args, command.executable, ...command.args]
  };
}

async function disposeEgressSession(input: {
  readonly session: { dispose(): Promise<void> };
  readonly hasPrimaryError: boolean;
  readonly env: ConfigEnvSource;
}): Promise<void> {
  try {
    await input.session.dispose();
  } catch (error) {
    const message = sanitizeForAgentError(error instanceof Error ? error.message : "unknown error", input.env);

    if (input.hasPrimaryError) {
      log("Claude Code follow-up responder egress cleanup failed", {
        level: "error",
        metadata: { message }
      });
      return;
    }

    throw new Error(`Claude Code follow-up responder egress cleanup failed: ${message}`);
  }
}

function parseFollowUpResponseOutput(stdout: string, request: FollowUpResponseRequest): FollowUpResponse {
  const output = extractClaudeStreamResultText(stdout, "Invalid follow-up response");
  const startIndex = output.indexOf(followUpResponseOutputStartMarker);
  if (startIndex < 0) {
    throw new Error("Invalid follow-up response: missing start marker");
  }

  const jsonStart = startIndex + followUpResponseOutputStartMarker.length;
  const endIndex = output.indexOf(followUpResponseOutputEndMarker, jsonStart);
  if (endIndex < 0) {
    throw new Error("Invalid follow-up response: missing end marker");
  }

  const json = output.slice(jsonStart, endIndex).trim();
  if (json.length === 0) {
    throw new Error("Invalid follow-up response: empty JSON payload");
  }

  let parsed: unknown;
  try {
    parsed = parseJsonObjectFromText(json);
  } catch {
    log("follow-up response payload was not parseable JSON", {
      level: "warn",
      metadata: { payloadPreview: json.slice(0, 4000) }
    });
    throw new Error("Invalid follow-up response: JSON payload is not parseable");
  }

  return parseFollowUpResponse(parsed, request.headSha);
}

function parseFollowUpResponse(value: unknown, expectedHeadSha: string): FollowUpResponse {
  const record = readRecord(value, "response");
  const body = readString(record.body, "body");
  const responseScope = readResponseScope(record.responseScope);
  const reviewedSha = readString(record.reviewedSha, "reviewedSha");

  if (reviewedSha !== expectedHeadSha) {
    throw new Error("Invalid follow-up response: reviewedSha must match the current head SHA");
  }

  const mergeSignal = readOptionalMergeSignal(record.mergeSignal);
  if (mergeSignal === undefined) {
    return {
      body,
      responseScope,
      reviewedSha
    };
  }

  return {
    body,
    responseScope,
    reviewedSha,
    mergeSignal
  };
}

function readResponseScope(value: unknown): "analysis-only" {
  if (value === "analysis-only") {
    return value;
  }

  throw new Error("Invalid follow-up response: responseScope must be analysis-only");
}

function readOptionalMergeSignal(value: unknown): MergeSignal | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (value === "PASS" || value === "BLOCKED" || value === "HUMAN_REVIEW_REQUIRED") {
    return value;
  }

  throw new Error("Invalid follow-up response: mergeSignal is not supported");
}

function readString(value: unknown, label: string): string {
  if (typeof value === "string" && value.trim().length > 0) {
    return value;
  }

  throw new Error(`Invalid follow-up response: ${label} must be a non-empty string`);
}

function readRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }

  throw new Error(`Invalid follow-up response: ${label} must be an object`);
}

function sanitizeForAgentError(message: string, env: ConfigEnvSource): string {
  let sanitized = message.length === 0 ? "no stderr/stdout" : message;

  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value.length > 0 && isSecretEnvironmentKey(key)) {
      sanitized = sanitized.split(value).join("[redacted]");
    }
  }

  return sanitized;
}
