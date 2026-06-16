// Claude Code invoked with `--print --output-format stream-json --verbose` emits one JSON
// event per line (JSONL). Intermediate events (system / assistant / user / tool results)
// stream as the agent works — which keeps the command runner's idle timeout fed so a busy
// run is never mistaken for a stall — and the run terminates with a single
// `{"type":"result"}` event whose `result` field holds the final answer text.
//
// We pull that final text out and hand it to the marker-based parsers. If no terminating
// result event is present (e.g. plain `--print` text output, or output that was cut off),
// we fall back to the raw stdout so the marker parser can still try to read it.

// Build the single stdin line for `claude --print --input-format stream-json`: one JSONL
// user message. Delivering the prompt on stdin (instead of as a CLI positional argument)
// matches the proven invocation and gives the CLI immediate stdin + EOF, so it never stalls
// waiting on stdin.
export function buildClaudeStreamUserMessage(prompt: string): string {
  return `${JSON.stringify({ type: "user", message: { role: "user", content: prompt } })}\n`;
}

// Parse a JSON object out of marker-delimited agent text, tolerating the common ways a model
// wraps it: a ```json / ``` code fence, or surrounding prose. Tries the rawest interpretation
// first, then a fence-stripped form, then the first `{`...last `}` slice. Throws if none parse.
export function parseJsonObjectFromText(text: string): unknown {
  let lastError: unknown;

  for (const candidate of jsonCandidates(text)) {
    try {
      return JSON.parse(candidate);
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError instanceof Error ? lastError : new SyntaxError("no parseable JSON object found");
}

function jsonCandidates(text: string): readonly string[] {
  const trimmed = text.trim();
  const candidates = [trimmed];

  const fenced = /^```[^\n]*\n([\s\S]*?)\n?```$/u.exec(trimmed);
  const fenceInner = fenced?.[1]?.trim();
  if (fenceInner !== undefined) {
    candidates.push(fenceInner);
  }

  for (const source of [trimmed, fenceInner]) {
    if (source === undefined) {
      continue;
    }
    const firstBrace = source.indexOf("{");
    const lastBrace = source.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      candidates.push(source.slice(firstBrace, lastBrace + 1));
    }
  }

  return candidates;
}

export function extractClaudeStreamResultText(stdout: string, errorLabel: string): string {
  const resultEvent = findTerminatingResultEvent(stdout);

  if (resultEvent === undefined) {
    return stdout;
  }

  if (resultEvent.is_error === true) {
    throw new Error(`${errorLabel}: agent run reported an error result`);
  }

  const subtype = resultEvent.subtype;
  if (typeof subtype === "string" && subtype !== "success") {
    throw new Error(`${errorLabel}: agent run did not complete successfully (${subtype})`);
  }

  const text = resultEvent.result;
  if (typeof text !== "string" || text.length === 0) {
    throw new Error(`${errorLabel}: stream-json result event has no result text`);
  }

  return text;
}

function findTerminatingResultEvent(stdout: string): Record<string, unknown> | undefined {
  let resultEvent: Record<string, unknown> | undefined;

  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Tolerate stray non-JSON lines (warnings, blank output) interleaved in the stream.
      continue;
    }

    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as { type?: unknown }).type === "result"
    ) {
      // Keep the last result event; a well-formed run emits exactly one at the end.
      resultEvent = parsed as Record<string, unknown>;
    }
  }

  return resultEvent;
}
