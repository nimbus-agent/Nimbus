import { describe, expect, it } from "bun:test";

import { formatRunSummary, formatWorkflowList, runDidNotFinish } from "./workflow-format.ts";

describe("formatWorkflowList", () => {
  it("shows name, step count, schedule, source and updated, and never the stored steps", () => {
    const steps = JSON.stringify([{ kind: "query" }, { kind: "run" }]);
    const lines = formatWorkflowList([
      {
        name: "morning",
        steps_json: steps,
        schedule: "0 8 * * 1-5",
        source: { kind: "imported", edited: true },
        updated_at: Date.UTC(2026, 10, 29, 9, 30),
      },
      { name: "plain", steps_json: "not json", updated_at: "x" },
    ]);
    const text = lines.join("\n");
    expect(lines[0]).toContain("Name");
    expect(text).not.toContain("kind");
    expect(text).toContain("morning");
    expect(text).toContain("0 8 * * 1-5");
    expect(text).toContain("imported (edited)");
    expect(text).toContain("2026-11-29 09:30");
    const plain = lines.find((l) => l.startsWith("plain")) ?? "";
    expect(plain).toMatch(/plain\s+\?\s+—\s+—\s+—$/);
  });

  it("says so when there are no workflows", () => {
    expect(formatWorkflowList([])).toEqual(["No saved workflows."]);
    expect(formatWorkflowList(undefined)).toEqual(["No saved workflows."]);
  });
});

describe("formatRunSummary", () => {
  it("counts ok, failed and other steps and names the run", () => {
    expect(
      formatRunSummary({
        runId: "r1",
        status: "error",
        stepResults: [{ status: "done" }, { status: "error" }, { status: "not_taken" }],
      }),
    ).toBe("Workflow run error: 3 steps, 1 ok, 1 failed, 1 other (run r1)");
  });

  it("gives the reason of each failed step, without control characters", () => {
    expect(
      formatRunSummary({
        runId: "r1",
        status: "error",
        stepResults: [
          { label: "note", status: "error", error: "not done: \u001b[31mUnknown vault_id" },
        ],
      }),
    ).toMatch(
      /^Workflow run error: 1 step, 0 ok, 1 failed \(run r1\)\n {2}note: not done: \P{Cc}*$/u,
    );
  });

  it('names a step "step" when its label is not text, never [object Object]', () => {
    const text = formatRunSummary({
      status: "error",
      stepResults: [
        { label: { a: 1 }, status: "error", error: "boom" },
        { status: "error", error: "bang" },
      ],
    });
    expect(text).toContain("\n  step: boom\n  step: bang");
    expect(text).not.toContain("[object Object]");
  });

  it("only a run that did its work, or a preview, counts as finished", () => {
    for (const status of ["error", "cancelled", "blocked_on_approval"]) {
      expect(runDidNotFinish({ status })).toBe(true);
    }
    for (const out of [{ status: "done" }, { status: "preview" }, { ok: true }, null]) {
      expect(runDidNotFinish(out)).toBe(false);
    }
  });

  it("returns undefined for a payload that is not a run result", () => {
    expect(formatRunSummary({ ok: true })).toBeUndefined();
    expect(formatRunSummary({ status: "abandoned" })).toBeUndefined();
    expect(formatRunSummary(null)).toBeUndefined();
  });
});
