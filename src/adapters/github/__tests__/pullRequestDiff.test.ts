import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeCommentableLines } from "../pullRequestDiff.js";

function sortedLines(lines: ReadonlySet<number> | undefined): number[] {
  return [...(lines ?? [])].sort((a, b) => a - b);
}

describe("computeCommentableLines", () => {
  it("collects added and context line numbers on the new-file side and skips removed lines", () => {
    const patch = [
      "@@ -1,3 +1,4 @@ function foo() {",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
      " return a;"
    ].join("\n");

    const map = computeCommentableLines([{ filePath: "src/foo.ts", patch }]);

    assert.deepEqual(sortedLines(map.get("src/foo.ts")), [1, 2, 3, 4]);
  });

  it("tracks the new-file line counter across multiple hunks", () => {
    const patch = ["@@ -1,1 +1,1 @@", " a", "@@ -10,1 +20,2 @@", "+x", " y"].join("\n");

    const map = computeCommentableLines([{ filePath: "f.ts", patch }]);

    assert.deepEqual(sortedLines(map.get("f.ts")), [1, 20, 21]);
  });

  it("omits files that have no patch (e.g. binary or too-large files)", () => {
    const map = computeCommentableLines([{ filePath: "assets/logo.png" }]);

    assert.equal(map.has("assets/logo.png"), false);
  });
});
