import { describe, expect, test } from "bun:test";
import { NO_ANSWER_LINE } from "../lib/owner-terminal.ts";
import {
  exitCodeForSave,
  exitCodeForTool,
  renderToolOutcome,
  renderToolSaveOutcome,
  TOOL_EXIT_CODES,
} from "./tool.ts";

function sink() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, sink: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
}

describe("tool create/save no_answer (OR-P2-NOTTY)", () => {
  test("exit 1, and the line says no answer rather than denied", () => {
    expect(exitCodeForTool({ status: "no_answer" })).toBe(TOOL_EXIT_CODES.denied);
    expect(exitCodeForSave({ status: "no_answer" })).toBe(TOOL_EXIT_CODES.denied);
    for (const render of [renderToolOutcome, renderToolSaveOutcome]) {
      const s = sink();
      render({ status: "no_answer" }, s.sink);
      expect(s.err.join("")).toBe(`nimbus: ${NO_ANSWER_LINE}\n`);
      expect(s.err.join("")).not.toContain("denied");
      expect(s.out).toEqual([]);
    }
  });
});
