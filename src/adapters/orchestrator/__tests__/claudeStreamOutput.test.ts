import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractClaudeStreamResultText, parseJsonObjectFromText } from "../claudeStreamOutput.js";

const label = "Invalid test result";

function toJsonl(events: readonly unknown[]): string {
  return events.map((event) => JSON.stringify(event)).join("\n");
}

describe("extractClaudeStreamResultText", () => {
  it("returns the result text from the terminating result event", () => {
    const stdout = toJsonl([
      { type: "system", subtype: "init", session_id: "s1" },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "working" }] } },
      { type: "result", subtype: "success", is_error: false, result: "FINAL ANSWER TEXT" }
    ]);

    assert.equal(extractClaudeStreamResultText(stdout, label), "FINAL ANSWER TEXT");
  });

  it("keeps the last result event when more than one is present", () => {
    const stdout = toJsonl([
      { type: "result", subtype: "success", is_error: false, result: "first" },
      { type: "result", subtype: "success", is_error: false, result: "second" }
    ]);

    assert.equal(extractClaudeStreamResultText(stdout, label), "second");
  });

  it("tolerates stray non-JSON lines interleaved in the stream", () => {
    const stdout = [
      "Warning: no stdin data received in 3s, proceeding without it.",
      "",
      JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }),
      "not json at all",
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ANSWER" })
    ].join("\n");

    assert.equal(extractClaudeStreamResultText(stdout, label), "ANSWER");
  });

  it("falls back to raw stdout when there is no terminating result event", () => {
    const stdout = "plain --print text without any stream-json result event";

    assert.equal(extractClaudeStreamResultText(stdout, label), stdout);
  });

  it("throws when the result event reports an error", () => {
    const stdout = JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true });

    assert.throws(() => extractClaudeStreamResultText(stdout, label), /Invalid test result: agent run reported an error result/u);
  });

  it("throws when the result event has a non-success subtype", () => {
    const stdout = JSON.stringify({ type: "result", subtype: "error_max_turns", result: "partial" });

    assert.throws(
      () => extractClaudeStreamResultText(stdout, label),
      /Invalid test result: agent run did not complete successfully \(error_max_turns\)/u
    );
  });

  it("throws when the result event carries no result text", () => {
    const stdout = JSON.stringify({ type: "result", subtype: "success", is_error: false });

    assert.throws(() => extractClaudeStreamResultText(stdout, label), /Invalid test result: stream-json result event has no result text/u);
  });
});

describe("parseJsonObjectFromText", () => {
  const expected = { reviewerAgentIds: ["reviewer-claude-code"], candidateFindings: [] };

  it("parses plain JSON", () => {
    assert.deepEqual(parseJsonObjectFromText(JSON.stringify(expected)), expected);
  });

  it("parses JSON wrapped in a ```json code fence", () => {
    assert.deepEqual(parseJsonObjectFromText(`\`\`\`json\n${JSON.stringify(expected)}\n\`\`\``), expected);
  });

  it("parses JSON wrapped in a bare ``` code fence", () => {
    assert.deepEqual(parseJsonObjectFromText(`\`\`\`\n${JSON.stringify(expected)}\n\`\`\``), expected);
  });

  it("parses a JSON object surrounded by prose", () => {
    assert.deepEqual(
      parseJsonObjectFromText(`Here is the result:\n${JSON.stringify(expected)}\nThanks!`),
      expected
    );
  });

  it("throws when no JSON object can be recovered", () => {
    assert.throws(() => parseJsonObjectFromText("no json here at all"));
  });
});
