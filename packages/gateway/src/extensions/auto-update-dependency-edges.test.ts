import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import {
  assertPlanMatchesManifest,
  orphanedAfterEdgeRewrite,
} from "./auto-update-dependency-edges.ts";
import type { AvailableUpdate, UpdatePlan } from "./auto-update-types.ts";

const dependsOn = { "com.example.b": { range: "^1.0.0" }, "com.example.a": { range: "^2.0.0" } };
const update = {
  id: "com.example.root",
  toVersion: "2.0.0",
  dependsOn,
} as unknown as AvailableUpdate;

function plan(deps: ReadonlyArray<{ id: string; range: string }>): UpdatePlan {
  return {
    plan: { nodes: [{ id: update.id, version: update.toVersion, deps }] },
  } as unknown as UpdatePlan;
}

const solved = [
  { id: "com.example.a", range: "^2.0.0" },
  { id: "com.example.b", range: "^1.0.0" },
];

describe("assertPlanMatchesManifest", () => {
  test("accepts the same dependencies in another order and returns the plan's edges", () => {
    expect(assertPlanMatchesManifest(update, plan(solved), dependsOn)).toEqual({
      id: update.id,
      version: "2.0.0",
      deps: solved as never,
    });
  });

  test.each([
    [
      "a declaration that gained a registry",
      plan(solved),
      {
        ...dependsOn,
        "com.example.a": { range: "^2.0.0", registry: "other" },
      },
    ],
    ["a plan solved from another range", plan([solved[0] as (typeof solved)[number]]), dependsOn],
    [
      "a plan with no node for this version",
      { plan: { nodes: [] } } as unknown as UpdatePlan,
      dependsOn,
    ],
  ])("refuses %s", (_name, p, declared) => {
    expect(() => assertPlanMatchesManifest(update, p, declared)).toThrow("update_conflicts:");
  });
});

describe("orphanedAfterEdgeRewrite", () => {
  test("reports nothing, without failing, when the graph cannot be read", () => {
    const db = new Database(":memory:");
    expect(orphanedAfterEdgeRewrite(db, update.id, ["com.example.a"])).toEqual([]);
    db.close();
  });
});
