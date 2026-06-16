// GitHub only accepts inline pull request review comments on lines that are part of the diff.
// Given the per-file unified-diff patches from the GitHub "list PR files" API, compute the set
// of RIGHT-side (new-file) line numbers that can carry an inline comment for each file: the
// added (`+`) and context (` `) lines. Removed (`-`) lines live on the LEFT side and do not
// advance the new-file line counter, so they are excluded.

export interface PullRequestChangedFile {
  readonly filePath: string;
  readonly patch?: string;
}

const hunkHeaderPattern = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;

export function computeCommentableLines(
  files: readonly PullRequestChangedFile[]
): ReadonlyMap<string, ReadonlySet<number>> {
  const byPath = new Map<string, ReadonlySet<number>>();

  for (const file of files) {
    if (file.patch === undefined || file.patch.length === 0) {
      continue;
    }
    byPath.set(file.filePath, parseCommentableRightLines(file.patch));
  }

  return byPath;
}

function parseCommentableRightLines(patch: string): ReadonlySet<number> {
  const lines = new Set<number>();
  let rightLine = 0;
  let inHunk = false;

  for (const raw of patch.split("\n")) {
    const header = hunkHeaderPattern.exec(raw);
    if (header !== null) {
      rightLine = Number.parseInt(header[1] ?? "", 10);
      inHunk = !Number.isNaN(rightLine);
      continue;
    }

    if (!inHunk) {
      continue;
    }

    const marker = raw.charAt(0);
    if (marker === "+" || marker === " ") {
      lines.add(rightLine);
      rightLine += 1;
    } else if (marker === "-") {
      // LEFT-side (removed) line: not commentable on the new file, does not advance rightLine.
    }
    // "\" (e.g. "\ No newline at end of file") or stray lines: ignore without advancing.
  }

  return lines;
}
