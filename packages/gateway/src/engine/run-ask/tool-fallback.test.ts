import { describe, expect, test } from "bun:test";

import type { PlanResult } from "../planner.ts";
import type { ExplainPartial } from "./explain.ts";
import { dispatchWithToolFallback } from "./tool-fallback.ts";

const searchPlan: PlanResult = {
  kind: "actions",
  actions: [{ type: "filesystem_search_files", payload: { input: { path: "/x", pattern: "*" } } }],
};

const movePlan: PlanResult = {
  kind: "actions",
  actions: [
    {
      type: "file.move",
      payload: { mcpToolId: "filesystem_move_file", input: { source: "a", destination: "b" } },
    },
  ],
};

function run(plan: PlanResult, err: Error, canConverse = true) {
  const chunks: string[] = [];
  const partial = { stage: "dispatch" } as ExplainPartial;
  const promise = dispatchWithToolFallback(
    plan,
    partial,
    { stream: true, sendChunk: (t) => chunks.push(t) },
    () => Promise.reject(err),
    { canConverse, answer: () => Promise.resolve({ reply: "indexed answer" }) },
  );
  return { promise, chunks };
}

describe("dispatchWithToolFallback", () => {
  test("a read-only search whose tool is missing falls back with a disclosure", async () => {
    const { promise, chunks } = run(searchPlan, new Error("Tool not found"));
    const out = await promise;
    expect(out.reply).toContain("file search was unavailable");
    expect(out.reply).toEndWith("indexed answer");
    expect(chunks.join("")).toContain("file search was unavailable");
  });

  test("an approved write whose tool is missing still fails — never answered 'instead'", async () => {
    const { promise, chunks } = run(movePlan, new Error("Tool not found"));
    await expect(promise).rejects.toThrow("Tool not found");
    expect(chunks).toEqual([]);
  });

  test("any other dispatch error propagates", async () => {
    const { promise } = run(searchPlan, new Error("boom"));
    await expect(promise).rejects.toThrow("boom");
  });

  test("no conversational path: the original error propagates", async () => {
    const { promise } = run(searchPlan, new Error("Tool not found"), false);
    await expect(promise).rejects.toThrow("Tool not found");
  });
});
