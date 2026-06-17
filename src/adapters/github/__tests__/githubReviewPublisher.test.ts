import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { ReviewPublication } from "../../../app/runEnsembleReview.js";
import type { FollowUpResponsePublication } from "../../../app/respondToReviewerMention.js";
import type { CodebaseEvidence } from "../../../domain/review/crossValidation.js";
import { resetLogSink, setLogSink } from "../../../shared/log.js";
import { createGitHubReviewPublisher, type GitHubReviewClient } from "../githubReviewPublisher.js";

function reviewPublication(
  evidence: readonly CodebaseEvidence[] = [{ filePath: "src/query.ts", lineStart: 12, observedInLocalCheckout: true }]
): ReviewPublication {
  return {
    context: {
      repositoryUrl: "https://github.com/kei781/sql-agent.git",
      repositoryFullName: "kei781/sql-agent",
      pullRequestNumber: 42,
      baseBranch: "main",
      headBranch: "feature/sql-guard",
      headSha: "abc123",
      localWorkspacePath: "/tmp/sql-agent"
    },
    findings: [
      {
        id: "sql-limit-bypass",
        fingerprint: "security:sql-limit-bypass:src/query.ts",
        reviewerAgentId: "reviewer-claude-code",
        title: "LIMIT can be bypassed",
        description: "The query path accepts model SQL without enforcing the default LIMIT.",
        severity: "blocker",
        evidence,
        validationStatus: "publishable",
        validatedByOrchestrator: true,
        corroboratingAgentIds: ["reviewer-codex"]
      }
    ],
    summary: {
      reviewedSha: "abc123",
      reviewerAgentIds: ["reviewer-claude-code", "reviewer-codex"],
      keptFindingCount: 1,
      droppedFindingCount: 0,
      dedupedFindingCount: 0,
      mergeSignal: "BLOCKED",
      humanReviewReasons: [],
      recommendedLabels: ["security-sensitive"],
      riskyPathMatches: [],
      markerLines: ["<!-- ai-reviewer:reviewed-sha=abc123 -->"]
    }
  };
}

function followUpPublication(): FollowUpResponsePublication {
  return {
    request: {
      repositoryFullName: "kei781/sql-agent",
      pullRequestNumber: 42,
      headSha: "abc123",
      commentId: 9001,
      commentRevisionKey: "sha256:abc",
      commentBody: "@ai-reviewer explain this",
      commentAuthorLogin: "kei781",
      matchedAlias: "@ai-reviewer",
      labels: [],
      blockedLabels: [],
      allowedResponseActions: ["analysis", "explanation", "risk-clarification", "re-review-signal"]
    },
    response: {
      body: "The risk is limited to the changed SQL guard.",
      responseScope: "analysis-only",
      reviewedSha: "abc123",
      mergeSignal: "HUMAN_REVIEW_REQUIRED"
    }
  };
}

describe("createGitHubReviewPublisher", () => {
  beforeEach(() => {
    setLogSink(() => undefined);
  });

  afterEach(() => {
    resetLogSink();
  });

  it("publishes review findings through a server-side installation token without approving", async () => {
    const calls: unknown[] = [];
    const client: GitHubReviewClient = {
      async createPullRequestReview(input) {
        calls.push({ method: "createPullRequestReview", ...input });
      },
      async createIssueComment(input) {
        calls.push({ method: "createIssueComment", ...input });
      },
      async addLabels(input) {
        calls.push({ method: "addLabels", ...input });
      }
    };
    const publisher = createGitHubReviewPublisher({
      tokenProvider: { async getInstallationToken() { return "installation-token"; } },
      client
    });

    await publisher.publishReview(reviewPublication());

    assert.equal(calls.length, 2);
    const review = calls[0] as {
      token: string;
      event: string;
      body: string;
      comments: readonly { path: string; line: number; body: string }[];
    };
    assert.equal(review.token, "installation-token");
    assert.equal(review.event, "COMMENT");
    assert.match(review.body, /Merge signal: BLOCKED/u);
    assert.deepEqual(review.comments, [
      {
        path: "src/query.ts",
        line: 12,
        body: [
          "### LIMIT can be bypassed",
          "",
          "Severity: blocker",
          "Reviewer: reviewer-claude-code",
          "Corroborated by: reviewer-codex",
          "Fingerprint: `security:sql-limit-bypass:src/query.ts`",
          "",
          "The query path accepts model SQL without enforcing the default LIMIT."
        ].join("\n")
      }
    ]);
    assert.deepEqual((calls[1] as { labels: readonly string[] }).labels, ["security-sensitive"]);
  });

  it("falls back to a body-only review when GitHub rejects the inline comments", async () => {
    const reviews: Array<{ body: string; comments: readonly { path: string; line: number }[] }> = [];
    let attempt = 0;
    const publisher = createGitHubReviewPublisher({
      tokenProvider: { async getInstallationToken() { return "installation-token"; } },
      client: {
        async createPullRequestReview(input) {
          attempt += 1;
          reviews.push({ body: input.body, comments: input.comments });
          if (attempt === 1) {
            throw new Error(
              "GitHub API request failed: POST /repos/kei781/sql-agent/pulls/42/reviews returned 422: line must be part of the diff"
            );
          }
        },
        async createIssueComment() {
          // not used here
        },
        async addLabels() {
          // not used here
        }
      }
    });

    await publisher.publishReview(reviewPublication());

    assert.equal(reviews.length, 2);
    assert.equal(reviews[0]?.comments.length, 1);
    assert.equal(reviews[1]?.comments.length, 0);
    // Findings are folded into the body-only fallback so they are not lost.
    assert.match(reviews[1]?.body ?? "", /## Findings/u);
    assert.match(reviews[1]?.body ?? "", /LIMIT can be bypassed/u);
    assert.match(reviews[1]?.body ?? "", /src\/query\.ts:12/u);
  });

  it("places inline comments only on lines that are part of the diff", async () => {
    const reviews: Array<{ body: string; comments: readonly { path: string; line: number }[] }> = [];
    const publisher = createGitHubReviewPublisher({
      tokenProvider: { async getInstallationToken() { return "installation-token"; } },
      client: {
        async createPullRequestReview(input) {
          reviews.push({ body: input.body, comments: input.comments });
        },
        async createIssueComment() {},
        async addLabels() {},
        async listPullRequestChangedFiles() {
          return [
            {
              filePath: "src/query.ts",
              patch: ["@@ -10,3 +10,4 @@", " ctx10", " ctx11", "+added12", " ctx13"].join("\n")
            }
          ];
        }
      }
    });

    await publisher.publishReview(reviewPublication());

    assert.equal(reviews.length, 1);
    assert.deepEqual(reviews[0]?.comments.map((comment) => ({ path: comment.path, line: comment.line })), [
      { path: "src/query.ts", line: 12 }
    ]);
    // All findings placed inline → no body findings section.
    assert.doesNotMatch(reviews[0]?.body ?? "", /## Findings/u);
  });

  it("resolves a commentable line from a huge evidence range without scanning the range", async () => {
    const reviews: Array<{ comments: readonly { path: string; line: number }[] }> = [];
    const publisher = createGitHubReviewPublisher({
      tokenProvider: { async getInstallationToken() { return "installation-token"; } },
      client: {
        async createPullRequestReview(input) {
          reviews.push({ comments: input.comments });
        },
        async createIssueComment() {},
        async addLabels() {},
        async listPullRequestChangedFiles() {
          return [
            {
              filePath: "src/query.ts",
              patch: ["@@ -10,3 +10,4 @@", " ctx10", " ctx11", "+added12", " ctx13"].join("\n")
            }
          ];
        }
      }
    });

    // A prompt-injected agent could emit an enormous lineEnd; the publisher must not walk it.
    await publisher.publishReview(
      reviewPublication([{ filePath: "src/query.ts", lineStart: 1, lineEnd: 2_000_000_000, observedInLocalCheckout: true }])
    );

    // Picks the smallest commentable line that falls in the range (10), without walking to 2e9.
    assert.deepEqual(reviews[0]?.comments.map((comment) => ({ path: comment.path, line: comment.line })), [
      { path: "src/query.ts", line: 10 }
    ]);
  });

  it("moves findings whose evidence is outside the diff into the review body", async () => {
    const reviews: Array<{ body: string; comments: readonly { path: string; line: number }[] }> = [];
    const publisher = createGitHubReviewPublisher({
      tokenProvider: { async getInstallationToken() { return "installation-token"; } },
      client: {
        async createPullRequestReview(input) {
          reviews.push({ body: input.body, comments: input.comments });
        },
        async createIssueComment() {},
        async addLabels() {},
        async listPullRequestChangedFiles() {
          // The diff only touches lines 1-3, but the finding cites line 12.
          return [{ filePath: "src/query.ts", patch: ["@@ -1,2 +1,3 @@", " a", "+b", " c"].join("\n") }];
        }
      }
    });

    await publisher.publishReview(reviewPublication());

    assert.equal(reviews.length, 1);
    assert.equal(reviews[0]?.comments.length, 0);
    assert.match(reviews[0]?.body ?? "", /## Findings/u);
    assert.match(reviews[0]?.body ?? "", /LIMIT can be bypassed/u);
    assert.match(reviews[0]?.body ?? "", /src\/query\.ts:12/u);
  });

  it("publishes skips, failures, and follow-up responses as issue comments", async () => {
    const calls: unknown[] = [];
    const publisher = createGitHubReviewPublisher({
      tokenProvider: { async getInstallationToken() { return "installation-token"; } },
      client: {
        async createPullRequestReview(input) {
          calls.push({ method: "createPullRequestReview", ...input });
        },
        async createIssueComment(input) {
          calls.push({ method: "createIssueComment", ...input });
        }
      }
    });

    await publisher.publishSkip({
      deliveryId: "delivery-1",
      repositoryFullName: "kei781/sql-agent",
      pullRequestNumber: 42,
      headSha: "abc123",
      reason: "draft"
    });
    await publisher.publishFailure({
      deliveryId: "delivery-2",
      repositoryFullName: "kei781/sql-agent",
      pullRequestNumber: 42,
      headSha: "abc123",
      stage: "prepare-workspace",
      message: "secret=BEGIN PRIVATE KEY"
    });
    await publisher.publishFollowUpResponse(followUpPublication());

    assert.equal(calls.length, 3);
    assert.match((calls[0] as { body: string }).body, /Skipped automated review/u);
    assert.match((calls[1] as { body: string }).body, /Review server failure/u);
    assert.doesNotMatch((calls[1] as { body: string }).body, /BEGIN PRIVATE KEY/u);
    assert.match((calls[2] as { body: string }).body, /The risk is limited/u);
  });
});
