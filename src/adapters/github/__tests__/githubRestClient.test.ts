import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createGitHubRestClient } from "../githubRestClient.js";

interface RecordedFetch {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | null;
  readonly body?: unknown;
}

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

describe("createGitHubRestClient", () => {
  it("implements GitHub App installation token calls with bearer app JWTs", async () => {
    const calls: RecordedFetch[] = [];
    const client = createGitHubRestClient({
      baseUrl: "https://api.github.test",
      fetch: async (url, init) => {
        calls.push({
          url: String(url),
          method: init.method ?? "GET",
          authorization: new Headers(init.headers).get("authorization"),
          body: init.body === undefined ? undefined : JSON.parse(String(init.body))
        });

        if (String(url).endsWith("/repos/kei781/sql-agent/installation")) {
          return createJsonResponse({ id: 123456 });
        }

        return createJsonResponse({ token: "installation-token", expires_at: "2026-06-09T12:10:00.000Z" });
      }
    });

    assert.equal(
      await client.getRepositoryInstallationId({
        appJwt: "app-jwt",
        repositoryFullName: "kei781/sql-agent"
      }),
      123456
    );
    assert.deepEqual(
      await client.createInstallationAccessToken({
        appJwt: "app-jwt",
        installationId: 123456
      }),
      {
        token: "installation-token",
        expiresAt: "2026-06-09T12:10:00.000Z"
      }
    );

    assert.deepEqual(calls.map((call) => [call.method, call.url, call.authorization]), [
      ["GET", "https://api.github.test/repos/kei781/sql-agent/installation", "Bearer app-jwt"],
      ["POST", "https://api.github.test/app/installations/123456/access_tokens", "Bearer app-jwt"]
    ]);
  });

  it("posts pull request reviews, issue comments, and labels with installation tokens", async () => {
    const calls: RecordedFetch[] = [];
    const client = createGitHubRestClient({
      baseUrl: "https://api.github.test",
      fetch: async (url, init) => {
        calls.push({
          url: String(url),
          method: init.method ?? "GET",
          authorization: new Headers(init.headers).get("authorization"),
          body: init.body === undefined ? undefined : JSON.parse(String(init.body))
        });

        return createJsonResponse({ ok: true });
      }
    });

    await client.createPullRequestReview({
      token: "installation-token",
      repositoryFullName: "kei781/sql-agent",
      pullRequestNumber: 42,
      event: "COMMENT",
      body: "summary",
      comments: [{ path: "src/query.ts", line: 12, body: "finding" }]
    });
    await client.createIssueComment({
      token: "installation-token",
      repositoryFullName: "kei781/sql-agent",
      issueNumber: 42,
      body: "skip"
    });
    assert.ok(client.addLabels);
    await client.addLabels({
      token: "installation-token",
      repositoryFullName: "kei781/sql-agent",
      issueNumber: 42,
      labels: ["security-sensitive"]
    });

    assert.deepEqual(calls.map((call) => [call.method, call.url, call.authorization]), [
      ["POST", "https://api.github.test/repos/kei781/sql-agent/pulls/42/reviews", "Bearer installation-token"],
      ["POST", "https://api.github.test/repos/kei781/sql-agent/issues/42/comments", "Bearer installation-token"],
      ["POST", "https://api.github.test/repos/kei781/sql-agent/issues/42/labels", "Bearer installation-token"]
    ]);
    assert.deepEqual(calls[0]?.body, {
      event: "COMMENT",
      body: "summary",
      comments: [{ path: "src/query.ts", line: 12, body: "finding" }]
    });
    assert.deepEqual(calls[2]?.body, { labels: ["security-sensitive"] });
  });

  it("reads pull request changed paths and metadata with installation tokens", async () => {
    const calls: RecordedFetch[] = [];
    const client = createGitHubRestClient({
      baseUrl: "https://api.github.test",
      fetch: async (url, init) => {
        calls.push({
          url: String(url),
          method: init.method ?? "GET",
          authorization: new Headers(init.headers).get("authorization")
        });

        if (String(url).endsWith("/repos/kei781/sql-agent/pulls/42/files?per_page=100&page=1")) {
          return new Response(JSON.stringify([{ filename: "src/server.ts" }]), {
            status: 200,
            headers: {
              "content-type": "application/json",
              link: '<https://api.github.test/repos/kei781/sql-agent/pulls/42/files?per_page=100&page=2>; rel="next"'
            }
          });
        }

        if (String(url).endsWith("/repos/kei781/sql-agent/pulls/42/files?per_page=100&page=2")) {
          return createJsonResponse([{ filename: "README.md" }]);
        }

        return createJsonResponse({
          state: "closed",
          head: {
            sha: "abc123",
            repo: {
              full_name: "someone/sql-agent",
              fork: true
            }
          },
          base: {
            repo: {
              full_name: "kei781/sql-agent"
            }
          }
        });
      }
    });

    assert.deepEqual(
      await client.listPullRequestChangedPaths({
        token: "installation-token",
        repositoryFullName: "kei781/sql-agent",
        pullRequestNumber: 42
      }),
      ["src/server.ts", "README.md"]
    );
    assert.deepEqual(
      await client.getPullRequestMetadata({
        token: "installation-token",
        repositoryFullName: "kei781/sql-agent",
        pullRequestNumber: 42
      }),
      {
        headSha: "abc123",
        isClosed: true,
        isFork: true
      }
    );

    assert.deepEqual(calls.map((call) => [call.method, call.url, call.authorization]), [
      [
        "GET",
        "https://api.github.test/repos/kei781/sql-agent/pulls/42/files?per_page=100&page=1",
        "Bearer installation-token"
      ],
      [
        "GET",
        "https://api.github.test/repos/kei781/sql-agent/pulls/42/files?per_page=100&page=2",
        "Bearer installation-token"
      ],
      ["GET", "https://api.github.test/repos/kei781/sql-agent/pulls/42", "Bearer installation-token"]
    ]);
  });

  it("reads changed files with their diff patches across pages", async () => {
    const client = createGitHubRestClient({
      baseUrl: "https://api.github.test",
      fetch: async (url) => {
        if (String(url).endsWith("page=1")) {
          return new Response(
            JSON.stringify([{ filename: "src/query.ts", patch: "@@ -1,1 +1,2 @@\n a\n+b" }, { filename: "assets/logo.png" }]),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                link: '<https://api.github.test/repos/kei781/sql-agent/pulls/42/files?per_page=100&page=2>; rel="next"'
              }
            }
          );
        }

        return createJsonResponse([{ filename: "README.md", patch: "@@ -0,0 +1 @@\n+docs" }]);
      }
    });

    const listChangedFiles = client.listPullRequestChangedFiles;
    assert.ok(listChangedFiles);
    assert.deepEqual(
      await listChangedFiles({
        token: "installation-token",
        repositoryFullName: "kei781/sql-agent",
        pullRequestNumber: 42
      }),
      [
        { filePath: "src/query.ts", patch: "@@ -1,1 +1,2 @@\n a\n+b" },
        { filePath: "assets/logo.png" },
        { filePath: "README.md", patch: "@@ -0,0 +1 @@\n+docs" }
      ]
    );
  });

  it("reads full pull request details with installation tokens", async () => {
    const client = createGitHubRestClient({
      baseUrl: "https://api.github.test",
      fetch: async () =>
        createJsonResponse({
          state: "open",
          draft: false,
          head: {
            ref: "feature/sql-guard",
            sha: "abc123",
            repo: { full_name: "kei781/sql-agent", fork: false }
          },
          base: {
            ref: "main",
            repo: { full_name: "kei781/sql-agent", clone_url: "https://github.com/kei781/sql-agent.git" }
          }
        })
    });

    assert.deepEqual(
      await client.getPullRequestDetails({
        token: "installation-token",
        repositoryFullName: "kei781/sql-agent",
        pullRequestNumber: 42
      }),
      {
        repositoryUrl: "https://github.com/kei781/sql-agent.git",
        baseBranch: "main",
        headBranch: "feature/sql-guard",
        headSha: "abc123",
        isDraft: false,
        isClosed: false,
        isFork: false
      }
    );
  });

  it("flags drafts and cross-repo heads as draft/fork in pull request details", async () => {
    const client = createGitHubRestClient({
      fetch: async () =>
        createJsonResponse({
          state: "closed",
          draft: true,
          head: { ref: "feature", sha: "deadbeef", repo: { full_name: "someone/sql-agent", fork: false } },
          base: {
            ref: "main",
            repo: { full_name: "kei781/sql-agent", clone_url: "https://github.com/kei781/sql-agent.git" }
          }
        })
    });

    const details = await client.getPullRequestDetails({
      token: "installation-token",
      repositoryFullName: "kei781/sql-agent",
      pullRequestNumber: 7
    });

    assert.equal(details.isDraft, true);
    assert.equal(details.isClosed, true);
    assert.equal(details.isFork, true);
  });

  it("fails closed for malformed repository names in read-only pull request calls", async () => {
    const client = createGitHubRestClient({
      fetch: async () => createJsonResponse({ ok: true })
    });

    await assert.rejects(
      () =>
        client.listPullRequestChangedPaths({
          token: "installation-token",
          repositoryFullName: "owner/repo/extra",
          pullRequestNumber: 42
        }),
      /owner\/repo/u
    );
    await assert.rejects(
      () =>
        client.getPullRequestMetadata({
          token: "installation-token",
          repositoryFullName: "owner",
          pullRequestNumber: 42
        }),
      /owner\/repo/u
    );
  });

  it("throws sanitized errors for failed GitHub API responses", async () => {
    const client = createGitHubRestClient({
      baseUrl: "https://api.github.test",
      fetch: async () => createJsonResponse({ message: "token expired" }, 401)
    });

    await assert.rejects(
      () =>
        client.createIssueComment({
          token: "secret-token",
          repositoryFullName: "kei781/sql-agent",
          issueNumber: 42,
          body: "body"
        }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /GitHub API request failed/u);
        // The GitHub response body is surfaced for diagnosis (e.g. 422 validation details)...
        assert.match(error.message, /token expired/u);
        // ...but the request's auth token never leaks into the error.
        assert.doesNotMatch(error.message, /secret-token/u);
        return true;
      }
    );
  });
});
