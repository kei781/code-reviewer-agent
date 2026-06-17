import {
  buildOrchestratorHarness,
  orchestratorOutputEndMarker,
  orchestratorOutputStartMarker
} from "../../agents/orchestratorHarness.js";
import type {
  OrchestratedReviewResult,
  ReviewOrchestratorPort
} from "../../app/runEnsembleReview.js";
import type {
  CandidateReviewFinding,
  CodebaseEvidence
} from "../../domain/review/crossValidation.js";
import type { PullRequestReviewContext } from "../../domain/review/pullRequestReviewContext.js";
import { getProcessEnvironment, type ConfigEnvSource } from "../../shared/config.js";
import type { ModelEgressGuard } from "../network/modelEgressGuard.js";
import type { CommandInvocation, CommandRunner } from "../workspace/commandRunner.js";
import { buildAgentEnvironment, isSecretEnvironmentKey } from "./agentEnvironment.js";
import {
  buildClaudeStreamUserMessage,
  extractClaudeStreamResultText,
  parseJsonObjectFromText
} from "./claudeStreamOutput.js";
import { log } from "../../shared/log.js";

export {
  orchestratorOutputEndMarker,
  orchestratorOutputStartMarker
} from "../../agents/orchestratorHarness.js";

export interface ClaudeCodeOrchestratorAdapterOptions {
  readonly command: string;
  readonly commandArgs?: readonly string[];
  readonly commandRunner: CommandRunner;
  readonly egressGuard: ModelEgressGuard;
  readonly baseEnv?: ConfigEnvSource;
  readonly executionCwd?: string;
  readonly idleTimeoutMs?: number;
}

// Drive the agent over the stream-json protocol (matches the proven ax-builder invocation):
// the harness prompt is delivered on stdin as a stream-json user message, and Claude Code
// emits incremental JSONL events while it works instead of buffering everything until the
// end. `--output-format stream-json` requires `--verbose`. The steady event stream keeps the
// command runner's idle timeout from tripping on a healthy long review and leaves a trail
// showing how far a stalled run got; the run ends with a single `result` event.
const defaultClaudeCodeArgs = [
  "--print",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose"
] as const;

export function createClaudeCodeOrchestratorAdapter(
  options: ClaudeCodeOrchestratorAdapterOptions
): ReviewOrchestratorPort {
  const baseEnv = options.baseEnv ?? getProcessEnvironment();
  const commandArgs = options.commandArgs ?? defaultClaudeCodeArgs;

  return {
    async runIndependentReviews(context) {
      const session = await options.egressGuard.enter();

      try {
        const result = await options.commandRunner.run(applyEgressCommandWrapper(session, {
          executable: options.command,
          args: [...commandArgs],
          stdin: buildClaudeStreamUserMessage(buildOrchestratorHarness(context)),
          env: buildAgentEnvironment(baseEnv, session.env),
          envMode: "replace",
          ...(options.executionCwd === undefined ? {} : { cwd: options.executionCwd }),
          ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs })
        }));

        if (result.exitCode !== 0) {
          throw new Error(
            `Claude Code orchestrator command failed with exit code ${result.exitCode}: ${sanitizeForAgentError(
              `${result.stderr}\n${result.stdout}`.trim(),
              { ...baseEnv, ...session.env }
            )}`
          );
        }

        return parseOrchestratorOutput(result.stdout);
      } finally {
        await session.dispose();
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

function parseOrchestratorOutput(stdout: string): OrchestratedReviewResult {
  const output = extractClaudeStreamResultText(stdout, "Invalid orchestrator review result");
  const startIndex = output.indexOf(orchestratorOutputStartMarker);
  if (startIndex < 0) {
    throw new Error("Invalid orchestrator review result: missing start marker");
  }

  const jsonStart = startIndex + orchestratorOutputStartMarker.length;
  const endIndex = output.indexOf(orchestratorOutputEndMarker, jsonStart);
  if (endIndex < 0) {
    throw new Error("Invalid orchestrator review result: missing end marker");
  }

  const json = output.slice(jsonStart, endIndex).trim();
  if (json.length === 0) {
    throw new Error("Invalid orchestrator review result: empty JSON payload");
  }

  let parsed: unknown;
  try {
    parsed = parseJsonObjectFromText(json);
  } catch {
    // Surface what the agent actually emitted between the markers so the contract mismatch
    // (e.g. prose or a malformed object) can be diagnosed without re-running the whole review.
    log("orchestrator review payload was not parseable JSON", {
      level: "warn",
      metadata: { payloadPreview: json.slice(0, 4000) }
    });
    throw new Error("Invalid orchestrator review result: JSON payload is not parseable");
  }

  return parseReviewResult(parsed);
}

function parseReviewResult(value: unknown): OrchestratedReviewResult {
  const record = readRecord(value, "result");
  const reviewerAgentIds = readStringArray(record.reviewerAgentIds, "reviewerAgentIds");
  const candidateFindings = readFindingArray(record.candidateFindings);
  const corroboratingAgentIdsByFindingId = readStringArrayRecord(
    record.corroboratingAgentIdsByFindingId,
    "corroboratingAgentIdsByFindingId"
  );

  return {
    reviewerAgentIds,
    candidateFindings,
    corroboratingAgentIdsByFindingId
  };
}

function readFindingArray(value: unknown): readonly CandidateReviewFinding[] {
  if (!Array.isArray(value)) {
    throw new Error("Invalid orchestrator review result: candidateFindings must be an array");
  }

  return value.map(readCandidateFinding);
}

function readCandidateFinding(value: unknown): CandidateReviewFinding {
  const record = readRecord(value, "candidateFinding");
  const reviewerAgentId = readReviewerAgentId(record.reviewerAgentId);
  const severity = readSeverity(record.severity);

  return {
    id: readString(record.id, "candidateFinding.id"),
    fingerprint: readString(record.fingerprint, "candidateFinding.fingerprint"),
    reviewerAgentId,
    title: readString(record.title, "candidateFinding.title"),
    description: readString(record.description, "candidateFinding.description"),
    evidence: readEvidenceArray(record.evidence),
    severity
  };
}

function readEvidenceArray(value: unknown): readonly CodebaseEvidence[] {
  if (!Array.isArray(value)) {
    throw new Error("Invalid orchestrator review result: evidence must be an array");
  }

  return value.map(readEvidence);
}

function readEvidence(value: unknown): CodebaseEvidence {
  const record = readRecord(value, "evidence");
  const lineStart = readPositiveInteger(record.lineStart, "evidence.lineStart");
  const lineEnd = record.lineEnd;

  if (record.observedInLocalCheckout !== true) {
    throw new Error("Invalid orchestrator review result: evidence must be observed in the local checkout");
  }

  if (lineEnd !== undefined) {
    const parsedLineEnd = readPositiveInteger(lineEnd, "evidence.lineEnd");
    if (parsedLineEnd < lineStart) {
      throw new Error("Invalid orchestrator review result: evidence.lineEnd must not precede lineStart");
    }

    return {
      filePath: readString(record.filePath, "evidence.filePath"),
      lineStart,
      lineEnd: parsedLineEnd,
      observedInLocalCheckout: true
    };
  }

  return {
    filePath: readString(record.filePath, "evidence.filePath"),
    lineStart,
    observedInLocalCheckout: true
  };
}

function readStringArrayRecord(value: unknown, label: string): Readonly<Record<string, readonly string[]>> {
  const record = readRecord(value, label);
  const parsed: Record<string, readonly string[]> = {};

  for (const [key, strings] of Object.entries(record)) {
    parsed[key] = readStringArray(strings, `${label}.${key}`);
  }

  return parsed;
}

function readStringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid orchestrator review result: ${label} must be an array`);
  }

  return value.map((item, index) => readString(item, `${label}[${index}]`));
}

function readReviewerAgentId(value: unknown): CandidateReviewFinding["reviewerAgentId"] {
  // Normalize common variants ("claude", "claude-code", "codex") to the canonical agent ids
  // so a small wording drift in the model output does not fail the whole review.
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized.includes("codex")) {
      return "reviewer-codex";
    }
    if (normalized.includes("claude")) {
      return "reviewer-claude-code";
    }
  }

  throw new Error(`Invalid orchestrator review result: reviewerAgentId is not supported (${describeValue(value)})`);
}

// Only normalize unambiguous synonyms. Genuinely ambiguous values (e.g. "medium", "warning")
// are intentionally NOT mapped to "suggestion": silently downgrading them would be fail-open,
// since the merge gate only blocks on "blocker". They fall through to a thrown error instead,
// so an off-contract severity fails the review loudly rather than slipping through as PASS.
const blockerSeverityAliases = new Set(["blocker", "block", "critical", "high", "major", "error"]);
const suggestionSeverityAliases = new Set([
  "suggestion",
  "suggest",
  "nit",
  "nitpick",
  "info",
  "informational",
  "note",
  "low",
  "minor"
]);

function readSeverity(value: unknown): CandidateReviewFinding["severity"] {
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (blockerSeverityAliases.has(normalized)) {
      return "blocker";
    }
    if (suggestionSeverityAliases.has(normalized)) {
      return "suggestion";
    }
  }

  throw new Error(`Invalid orchestrator review result: severity is not supported (${describeValue(value)})`);
}

function describeValue(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : typeof value;
}

function readPositiveInteger(value: unknown, label: string): number {
  if (Number.isSafeInteger(value) && typeof value === "number" && value > 0) {
    return value;
  }

  throw new Error(`Invalid orchestrator review result: ${label} must be a positive integer`);
}

function readString(value: unknown, label: string): string {
  if (typeof value === "string" && value.trim().length > 0) {
    return value;
  }

  throw new Error(`Invalid orchestrator review result: ${label} must be a non-empty string`);
}

function readRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }

  throw new Error(`Invalid orchestrator review result: ${label} must be an object`);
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
