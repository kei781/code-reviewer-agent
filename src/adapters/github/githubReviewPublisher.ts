import type {
  ReviewFailurePublication,
  ReviewPublication,
  ReviewPublisherPort,
  ReviewSkipPublication
} from "../../app/runEnsembleReview.js";
import type {
  FollowUpFailurePublication,
  FollowUpPublisherPort,
  FollowUpResponsePublication,
  FollowUpSkipPublication
} from "../../app/respondToReviewerMention.js";
import type { CodebaseEvidence, CrossValidatedFinding } from "../../domain/review/crossValidation.js";
import { log } from "../../shared/log.js";
import type { GitHubInstallationTokenProvider } from "./githubAppInstallationToken.js";
import { computeCommentableLines, type PullRequestChangedFile } from "./pullRequestDiff.js";

export interface GitHubReviewComment {
  readonly path: string;
  readonly line: number;
  readonly body: string;
}

export interface GitHubCreatePullRequestReviewInput {
  readonly token: string;
  readonly repositoryFullName: string;
  readonly pullRequestNumber: number;
  readonly event: "COMMENT";
  readonly body: string;
  readonly comments: readonly GitHubReviewComment[];
}

export interface GitHubCreateIssueCommentInput {
  readonly token: string;
  readonly repositoryFullName: string;
  readonly issueNumber: number;
  readonly body: string;
}

export interface GitHubAddLabelsInput {
  readonly token: string;
  readonly repositoryFullName: string;
  readonly issueNumber: number;
  readonly labels: readonly string[];
}

export interface GitHubListChangedFilesInput {
  readonly token: string;
  readonly repositoryFullName: string;
  readonly pullRequestNumber: number;
}

export interface GitHubReviewClient {
  createPullRequestReview(input: GitHubCreatePullRequestReviewInput): Promise<void>;
  createIssueComment(input: GitHubCreateIssueCommentInput): Promise<void>;
  addLabels?(input: GitHubAddLabelsInput): Promise<void>;
  // Optional: lets the publisher place inline comments only on lines that are part of the diff.
  // When absent, every finding is attempted inline (with a body-only fallback on rejection).
  listPullRequestChangedFiles?(input: GitHubListChangedFilesInput): Promise<readonly PullRequestChangedFile[]>;
}

export interface GitHubReviewPublisherOptions {
  readonly tokenProvider: GitHubInstallationTokenProvider;
  readonly client: GitHubReviewClient;
}

type FailurePublication = ReviewFailurePublication | FollowUpFailurePublication;
type SkipPublication = ReviewSkipPublication | FollowUpSkipPublication;

export function createGitHubReviewPublisher(
  options: GitHubReviewPublisherOptions
): ReviewPublisherPort & FollowUpPublisherPort {
  async function publishReview(publication: ReviewPublication): Promise<void> {
    const token = await options.tokenProvider.getInstallationToken(publication.context.repositoryFullName);
    const reviewBase = {
      token,
      repositoryFullName: publication.context.repositoryFullName,
      pullRequestNumber: publication.context.pullRequestNumber,
      event: "COMMENT" as const
    };
    const { inlineComments, bodyFindings } = await partitionFindingsForReview(options.client, publication, token);
    const body =
      bodyFindings.length === 0 ? renderReviewBody(publication) : renderReviewBodyWithFindings(publication, bodyFindings);

    try {
      await options.client.createPullRequestReview({ ...reviewBase, body, comments: inlineComments });
    } catch (error) {
      // GitHub only accepts inline review comments on lines that are part of the PR diff. If an
      // inline comment is still rejected (e.g. the diff shifted, or no diff info was available),
      // fall back to a body-only review that folds every finding into the summary so the review
      // still posts instead of failing the whole run.
      if (inlineComments.length === 0) {
        throw error;
      }

      log("inline review rejected by GitHub; retrying as a body-only review", {
        level: "warn",
        metadata: { message: error instanceof Error ? error.message : String(error) }
      });

      await options.client.createPullRequestReview({
        ...reviewBase,
        body: renderReviewBodyWithFindings(publication, publication.findings),
        comments: []
      });
    }

    if (publication.summary.recommendedLabels.length > 0 && options.client.addLabels !== undefined) {
      await options.client.addLabels({
        token,
        repositoryFullName: publication.context.repositoryFullName,
        issueNumber: publication.context.pullRequestNumber,
        labels: publication.summary.recommendedLabels
      });
    }
  }

  async function publishFollowUpResponse(publication: FollowUpResponsePublication): Promise<void> {
    const token = await options.tokenProvider.getInstallationToken(publication.request.repositoryFullName);

    await options.client.createIssueComment({
      token,
      repositoryFullName: publication.request.repositoryFullName,
      issueNumber: publication.request.pullRequestNumber,
      body: renderFollowUpResponseBody(publication)
    });
  }

  const publishFailure: {
    (failure: ReviewFailurePublication): Promise<void>;
    (failure: FollowUpFailurePublication): Promise<void>;
  } = async (failure: FailurePublication): Promise<void> => {
    const token = await options.tokenProvider.getInstallationToken(failure.repositoryFullName);

    await options.client.createIssueComment({
      token,
      repositoryFullName: failure.repositoryFullName,
      issueNumber: failure.pullRequestNumber,
      body: renderFailureBody(failure)
    });
  };

  const publishSkip: {
    (skip: ReviewSkipPublication): Promise<void>;
    (skip: FollowUpSkipPublication): Promise<void>;
  } = async (skip: SkipPublication): Promise<void> => {
    const token = await options.tokenProvider.getInstallationToken(skip.repositoryFullName);

    await options.client.createIssueComment({
      token,
      repositoryFullName: skip.repositoryFullName,
      issueNumber: skip.pullRequestNumber,
      body: renderSkipBody(skip)
    });
  };

  return {
    publishReview,
    publishFollowUpResponse,
    publishFailure,
    publishSkip
  };
}

function renderReviewBody(publication: ReviewPublication): string {
  const summary = publication.summary;
  const lines = [
    "## AI ensemble review",
    "",
    `Reviewed SHA: ${summary.reviewedSha}`,
    `Merge signal: ${summary.mergeSignal}`,
    `Reviewer agents: ${summary.reviewerAgentIds.join(", ")}`,
    `Findings: ${summary.keptFindingCount} kept, ${summary.droppedFindingCount} dropped, ${summary.dedupedFindingCount} deduped`,
    `Human review reasons: ${summary.humanReviewReasons.length === 0 ? "none" : summary.humanReviewReasons.join(", ")}`,
    `Recommended labels: ${summary.recommendedLabels.length === 0 ? "none" : summary.recommendedLabels.join(", ")}`,
    "",
    ...summary.markerLines
  ];

  return lines.join("\n");
}

async function partitionFindingsForReview(
  client: GitHubReviewClient,
  publication: ReviewPublication,
  token: string
): Promise<{ readonly inlineComments: readonly GitHubReviewComment[]; readonly bodyFindings: readonly CrossValidatedFinding[] }> {
  // Without diff information, keep the prior behavior: attempt every finding inline and rely on
  // the body-only fallback if GitHub rejects it.
  if (client.listPullRequestChangedFiles === undefined) {
    return { inlineComments: publication.findings.flatMap(renderFindingComments), bodyFindings: [] };
  }

  const files = await client.listPullRequestChangedFiles({
    token,
    repositoryFullName: publication.context.repositoryFullName,
    pullRequestNumber: publication.context.pullRequestNumber
  });
  const commentableLines = computeCommentableLines(files);

  const inlineComments: GitHubReviewComment[] = [];
  const bodyFindings: CrossValidatedFinding[] = [];

  for (const finding of publication.findings) {
    const comments = commentableFindingComments(finding, commentableLines);
    if (comments.length > 0) {
      inlineComments.push(...comments);
    } else {
      // No evidence lands on a diff line — report it in the body instead of dropping it.
      bodyFindings.push(finding);
    }
  }

  return { inlineComments, bodyFindings };
}

function commentableFindingComments(
  finding: CrossValidatedFinding,
  commentableLines: ReadonlyMap<string, ReadonlySet<number>>
): readonly GitHubReviewComment[] {
  const comments: GitHubReviewComment[] = [];

  for (const evidence of finding.evidence) {
    const line = pickCommentableLine(evidence, commentableLines.get(evidence.filePath));
    if (line !== undefined) {
      comments.push({ path: evidence.filePath, line, body: renderFindingBody(finding) });
    }
  }

  return comments;
}

function pickCommentableLine(evidence: CodebaseEvidence, lines: ReadonlySet<number> | undefined): number | undefined {
  if (lines === undefined) {
    return undefined;
  }

  // Iterate the diff-bounded commentable set, not the evidence range: lineEnd comes from agent
  // output and could be enormous (a prompt-injected PR could emit 1..1_000_000_000), so walking
  // [lineStart, lineEnd] risks tying up the publish step. Pick the smallest commentable line
  // that falls within the evidence range.
  const end = evidence.lineEnd ?? evidence.lineStart;
  let chosen: number | undefined;
  for (const line of lines) {
    if (line >= evidence.lineStart && line <= end && (chosen === undefined || line < chosen)) {
      chosen = line;
    }
  }

  return chosen;
}

function renderReviewBodyWithFindings(
  publication: ReviewPublication,
  findings: readonly CrossValidatedFinding[]
): string {
  if (findings.length === 0) {
    return renderReviewBody(publication);
  }

  const sections = [renderReviewBody(publication), "", "## Findings"];
  for (const finding of findings) {
    sections.push("", renderFindingSection(finding));
  }

  return sections.join("\n");
}

function renderFindingSection(finding: CrossValidatedFinding): string {
  const locations = finding.evidence.map(formatEvidenceLocation).join(", ");

  return [
    `### ${finding.title}`,
    "",
    `Severity: ${finding.severity}`,
    `Reviewer: ${finding.reviewerAgentId}`,
    `Corroborated by: ${finding.corroboratingAgentIds.join(", ")}`,
    `Locations: ${locations}`,
    `Fingerprint: \`${finding.fingerprint}\``,
    "",
    finding.description
  ].join("\n");
}

function formatEvidenceLocation(evidence: CodebaseEvidence): string {
  const range = evidence.lineEnd === undefined ? `${evidence.lineStart}` : `${evidence.lineStart}-${evidence.lineEnd}`;
  return `${evidence.filePath}:${range}`;
}

function renderFindingComments(finding: CrossValidatedFinding): readonly GitHubReviewComment[] {
  return finding.evidence.map((evidence) => ({
    path: evidence.filePath,
    line: reviewLine(evidence),
    body: renderFindingBody(finding)
  }));
}

function renderFindingBody(finding: CrossValidatedFinding): string {
  return [
    `### ${finding.title}`,
    "",
    `Severity: ${finding.severity}`,
    `Reviewer: ${finding.reviewerAgentId}`,
    `Corroborated by: ${finding.corroboratingAgentIds.join(", ")}`,
    `Fingerprint: \`${finding.fingerprint}\``,
    "",
    finding.description
  ].join("\n");
}

function renderSkipBody(skip: SkipPublication): string {
  if (isFollowUpSkip(skip)) {
    return [
      "## Skipped reviewer follow-up",
      "",
      `Reason: ${skip.reason}`,
      `Head SHA: ${skip.headSha}`,
      `Comment ID: ${skip.commentId}`,
      `Blocked labels: ${skip.blockedLabels.length === 0 ? "none" : skip.blockedLabels.join(", ")}`
    ].join("\n");
  }

  return ["## Skipped automated review", "", `Reason: ${skip.reason}`, `Head SHA: ${skip.headSha}`].join("\n");
}

function renderFailureBody(failure: FailurePublication): string {
  const lines = ["## Review server failure", "", `Stage: ${failure.stage}`, `Head SHA: ${failure.headSha}`];

  if (isFollowUpFailure(failure)) {
    lines.push(`Comment ID: ${failure.commentId}`);
  }

  lines.push("", "Details are retained in the server-side state store and logs.");
  return lines.join("\n");
}

function renderFollowUpResponseBody(publication: FollowUpResponsePublication): string {
  const lines = [
    publication.response.body,
    "",
    "---",
    `Reviewed SHA: ${publication.response.reviewedSha}`,
    `Response scope: ${publication.response.responseScope}`,
    `Source comment ID: ${publication.request.commentId}`
  ];

  if (publication.response.mergeSignal !== undefined) {
    lines.push(`Merge signal: ${publication.response.mergeSignal}`);
  }

  return lines.join("\n");
}

function reviewLine(evidence: CodebaseEvidence): number {
  return evidence.lineEnd ?? evidence.lineStart;
}

function isFollowUpFailure(failure: FailurePublication): failure is FollowUpFailurePublication {
  return "commentId" in failure;
}

function isFollowUpSkip(skip: SkipPublication): skip is FollowUpSkipPublication {
  return "commentId" in skip;
}
