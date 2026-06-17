import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  PullRequestWebhookEvent,
  ReviewRunResult,
  ReviewServerPorts,
  ReviewStateKey
} from "../../app/runEnsembleReview.js";
import type { GitHubPullRequestDetails } from "../../adapters/github/githubRestClient.js";
import {
  buildPullRequestReviewEvent,
  isRepositoryAllowed,
  parsePullRequestUrl,
  triggerPullRequestReview
} from "../manualReviewTrigger.js";

const details: GitHubPullRequestDetails = {
  repositoryUrl: "https://github.com/kei781/agent-common-repo.git",
  baseBranch: "main",
  headBranch: "codex/feature",
  headSha: "b54fb97",
  isDraft: false,
  isClosed: false,
  isFork: false
};

const publishedResult: ReviewRunResult = {
  status: "published",
  keptFindingCount: 1,
  droppedFindingCount: 0,
  dedupedFindingCount: 0,
  mergeSignal: "PASS"
};

describe("parsePullRequestUrl", () => {
  it("parses owner/repo and number from a PR URL", () => {
    assert.deepEqual(parsePullRequestUrl("https://github.com/kei781/agent-common-repo/pull/16"), {
      repositoryFullName: "kei781/agent-common-repo",
      pullRequestNumber: 16
    });
  });

  it("tolerates trailing path, query, and fragment", () => {
    for (const url of [
      "https://github.com/kei781/agent-common-repo/pull/16/files",
      "https://github.com/kei781/agent-common-repo/pull/16?w=1",
      "https://github.com/kei781/agent-common-repo/pull/16#discussion",
      "  https://github.com/kei781/agent-common-repo/pull/16  "
    ]) {
      assert.equal(parsePullRequestUrl(url).pullRequestNumber, 16);
    }
  });

  it("rejects non-pull-request and malformed URLs", () => {
    for (const url of [
      "https://github.com/kei781/agent-common-repo",
      "https://github.com/kei781/agent-common-repo/issues/16",
      "https://gitlab.com/kei781/agent-common-repo/pull/16",
      "https://github.com/kei781/agent-common-repo/pull/abc",
      "not a url"
    ]) {
      assert.throws(() => parsePullRequestUrl(url));
    }
  });
});

describe("isRepositoryAllowed", () => {
  it("allows any repo when the allowlist is empty (repo-agnostic)", () => {
    assert.equal(isRepositoryAllowed([], "kei781/agent-common-repo"), true);
  });

  it("allows a repo that is on a non-empty allowlist", () => {
    assert.equal(isRepositoryAllowed(["kei781/agent-common-repo"], "kei781/agent-common-repo"), true);
  });

  it("rejects a repo that is not on a non-empty allowlist", () => {
    assert.equal(isRepositoryAllowed(["kei781/other-repo"], "kei781/agent-common-repo"), false);
  });
});

describe("buildPullRequestReviewEvent", () => {
  it("maps PR details and changed paths into a review event", () => {
    const event = buildPullRequestReviewEvent({
      deliveryId: "manual-1",
      action: "synchronize",
      repositoryFullName: "kei781/agent-common-repo",
      pullRequestNumber: 16,
      details,
      changedPaths: ["src/a.ts", "src/b.ts"]
    });

    assert.deepEqual(event, {
      deliveryId: "manual-1",
      action: "synchronize",
      repositoryUrl: "https://github.com/kei781/agent-common-repo.git",
      repositoryFullName: "kei781/agent-common-repo",
      pullRequestNumber: 16,
      baseBranch: "main",
      headBranch: "codex/feature",
      headSha: "b54fb97",
      isDraft: false,
      isClosed: false,
      isFork: false,
      changedPaths: ["src/a.ts", "src/b.ts"]
    });
  });
});

describe("triggerPullRequestReview", () => {
  const target = { repositoryFullName: "kei781/agent-common-repo", pullRequestNumber: 16 };

  function createDeps() {
    const resets: ReviewStateKey[] = [];
    const runs: PullRequestWebhookEvent[] = [];
    const deps = {
      metadataProvider: {
        async getPullRequestDetails() {
          return details;
        },
        async listChangedPaths() {
          return ["src/a.ts"];
        }
      },
      reviewPorts: {} as ReviewServerPorts,
      resetReview: (key: ReviewStateKey) => {
        resets.push(key);
      },
      runReview: async (event: PullRequestWebhookEvent) => {
        runs.push(event);
        return publishedResult;
      }
    };

    return { deps, resets, runs };
  }

  it("fetches the PR, force-resets prior state by default, and runs the review", async () => {
    const { deps, resets, runs } = createDeps();

    const result = await triggerPullRequestReview(deps, target);

    assert.deepEqual(result, publishedResult);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.action, "synchronize");
    assert.equal(runs[0]?.headSha, "b54fb97");
    assert.equal(runs[0]?.repositoryUrl, "https://github.com/kei781/agent-common-repo.git");
    assert.deepEqual(runs[0]?.changedPaths, ["src/a.ts"]);
    assert.match(runs[0]?.deliveryId ?? "", /^manual-/u);
    assert.deepEqual(resets, [
      { repositoryFullName: "kei781/agent-common-repo", pullRequestNumber: 16, headSha: "b54fb97" }
    ]);
  });

  it("does not reset prior state when force is disabled", async () => {
    const { deps, resets, runs } = createDeps();

    await triggerPullRequestReview(deps, target, { force: false, action: "opened", deliveryId: "fixed-id" });

    assert.equal(resets.length, 0);
    assert.equal(runs[0]?.action, "opened");
    assert.equal(runs[0]?.deliveryId, "fixed-id");
  });
});
