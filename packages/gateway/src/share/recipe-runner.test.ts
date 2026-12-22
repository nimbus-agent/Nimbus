// packages/gateway/src/share/recipe-runner.test.ts
import { describe, expect, test } from "bun:test";
import { isReadOnlyToolId } from "./read-tool-registry.ts";
import { hasSafeParamsShape, replayShare, stepsFromShare } from "./recipe-runner.ts";
import type { ShareFile } from "./share-format.ts";

function shareWith(
  body: Partial<ShareFile["body"]> & { kind: "transcript" | "recipe" },
): ShareFile {
  return {
    format: "nimbus-share/v1",
    contentHash: "x",
    body: {
      sessionId: "s1",
      createdAt: 1,
      expiresAt: null,
      redactionSet: [],
      origin: { label: "h", pubkey: "P" },
      ...body,
    },
    sig: { alg: "ed25519", pubkey: "P", signature: "S" },
    forwarding: { hops: 0, chain: [] },
  };
}

describe("stepsFromShare", () => {
  test("recipe share → uses body.recipe.steps in order", () => {
    const share = shareWith({
      kind: "recipe",
      recipe: {
        recipeVersion: 1,
        sourceSessionId: "s1",
        generatedAt: 1,
        graphTraversals: [],
        steps: [
          {
            stepId: "step-1",
            tool: "gmail_list",
            service: "gmail",
            params: { a: 1 },
            status: "ok",
            dependsOn: [],
          },
          {
            stepId: "step-2",
            tool: "slack_search",
            service: "slack",
            params: {},
            status: "ok",
            dependsOn: [],
          },
        ],
      },
    });
    const { sourceSessionId, steps } = stepsFromShare(share);
    expect(sourceSessionId).toBe("s1");
    expect(steps.map((s) => s.tool)).toEqual(["gmail_list", "slack_search"]);
  });

  test("transcript share → synthesizes steps from body.toolCalls (ordered, step-N ids)", () => {
    const share = shareWith({
      kind: "transcript",
      toolCalls: [
        { toolId: "gmail_get", service: "gmail", params: { id: "1" }, status: "ok" },
        { toolId: "file_delete", service: "fs", params: { path: "/x" }, status: "ok" },
      ],
    });
    const { steps } = stepsFromShare(share);
    expect(steps.map((s) => s.stepId)).toEqual(["step-1", "step-2"]);
    expect(steps[1]?.tool).toBe("file_delete");
    expect(steps[1]?.dependsOn).toEqual([]);
  });

  test("malformed / missing recipe → empty steps (fail-safe)", () => {
    expect(stepsFromShare(shareWith({ kind: "recipe", recipe: undefined })).steps).toEqual([]);
    expect(stepsFromShare(shareWith({ kind: "recipe", recipe: { nope: true } })).steps).toEqual([]);
    expect(stepsFromShare(shareWith({ kind: "transcript" })).steps).toEqual([]);
  });

  test("transcript share with non-array toolCalls → empty steps, no throw", () => {
    const share = {
      ...shareWith({ kind: "transcript" }),
      body: { ...shareWith({ kind: "transcript" }).body, toolCalls: "not-an-array" },
    } as unknown as ShareFile;
    expect(() => stepsFromShare(share)).not.toThrow();
    expect(stepsFromShare(share).steps).toEqual([]);
  });

  test("transcript share with mixed valid/malformed toolCalls → only valid elements, sequential ids", () => {
    const share = {
      ...shareWith({ kind: "transcript" }),
      body: {
        ...shareWith({ kind: "transcript" }).body,
        toolCalls: [
          { toolId: "gmail_get", service: "gmail", params: { id: "1" }, status: "ok" },
          { service: "fs", params: {}, status: "ok" }, // missing toolId
          { toolId: "slack_search", service: "slack", params: {}, status: "ok" },
        ],
      },
    } as unknown as ShareFile;
    const { steps } = stepsFromShare(share);
    expect(steps).toHaveLength(2);
    expect(steps[0]?.stepId).toBe("step-1");
    expect(steps[0]?.tool).toBe("gmail_get");
    expect(steps[1]?.stepId).toBe("step-2");
    expect(steps[1]?.tool).toBe("slack_search");
  });
});

describe("replayShare", () => {
  test("recipe share → report over its steps", async () => {
    const share = shareWith({
      kind: "recipe",
      recipe: {
        recipeVersion: 1,
        sourceSessionId: "s1",
        generatedAt: 1,
        graphTraversals: [],
        steps: [
          {
            stepId: "step-1",
            tool: "gmail_list",
            service: "gmail",
            params: {},
            status: "ok",
            dependsOn: [],
          },
        ],
      },
    });
    const report = await replayShare(share, {
      isReadOnly: () => true,
      run: async () => ({ kind: "ran", ok: true }),
    });
    expect(report.summary.total).toBe(1);
    expect(report.steps[0]?.status).toBe("match");
  });

  // SECURITY-LOAD-BEARING (spec §8.1 / §11): a write tool absent from HITL_REQUIRED_BACKING must be
  // skipped-non-read and NEVER handed to the executor, under the REAL classifier.
  test("a write tool absent from HITL is skipped-non-read and never executed", async () => {
    const executed: string[] = [];
    const share = shareWith({
      kind: "transcript",
      toolCalls: [
        { toolId: "acme_destroy", service: "acme", params: { all: true }, status: "ok" }, // write, not in HITL
        { toolId: "snowflake_tag_set", service: "snowflake", params: {}, status: "ok" }, // write, IS in HITL
        { toolId: "gmail_get", service: "gmail", params: {}, status: "ok" }, // genuine read
      ],
    });
    const report = await replayShare(share, {
      isReadOnly: isReadOnlyToolId, // the REAL positive allowlist
      run: async (toolId) => {
        executed.push(toolId);
        return { kind: "ran", ok: true };
      },
    });
    expect(executed).toEqual(["gmail_get"]); // ONLY the read tool was executed
    expect(report.steps[0]?.status).toBe("skipped-non-read"); // acme_destroy (HITL-absent write)
    expect(report.steps[1]?.status).toBe("skipped-non-read"); // snowflake_tag_set (HITL-present write)
    expect(report.steps[2]?.status).toBe("match"); // gmail_get
  });
});

// ---------------------------------------------------------------------------
// Untrusted-step parsing: a share file is attacker-controlled, so every field of every step is
// validated and a malformed one is dropped — never coerced into something executable.
// ---------------------------------------------------------------------------

describe("stepsFromShare — per-step validation and defaults", () => {
  test("drops malformed recipe steps and defaults the optional fields of the rest", () => {
    const share = shareWith({
      kind: "recipe",
      recipe: {
        steps: [
          null,
          "gmail_list",
          { tool: "gmail_list" }, // no service
          { tool: 7, service: "gmail" }, // non-string tool
          { tool: "gmail_list", service: "gmail" }, // valid, every optional field absent
          {
            tool: "slack_search",
            service: "slack",
            stepId: "custom-id",
            status: "error",
            params: { q: "x" },
            dependsOn: ["step-5", 7, null, "custom-0"],
          },
          { tool: "notion_get", service: "notion", status: 3, dependsOn: "step-5" },
        ],
      },
    });
    const { steps } = stepsFromShare(share);
    expect(steps).toEqual([
      // The default id comes from the step's position in the RAW array (index 4 -> "step-5"),
      // so it still lines up with what the recipe author's own numbering meant.
      {
        stepId: "step-5",
        tool: "gmail_list",
        service: "gmail",
        params: undefined,
        status: "ok",
        dependsOn: [],
      },
      {
        stepId: "custom-id",
        tool: "slack_search",
        service: "slack",
        params: { q: "x" },
        status: "error",
        // Non-string dependency ids are filtered out, not stringified.
        dependsOn: ["step-5", "custom-0"],
      },
      {
        stepId: "step-7",
        tool: "notion_get",
        service: "notion",
        params: undefined,
        // A non-string status and a non-array dependsOn both fall back to their defaults.
        status: "ok",
        dependsOn: [],
      },
    ]);
  });

  test("a recipe that is not an object yields zero steps", () => {
    expect(stepsFromShare(shareWith({ kind: "recipe", recipe: null })).steps).toEqual([]);
    expect(stepsFromShare(shareWith({ kind: "recipe", recipe: "steps" })).steps).toEqual([]);
  });

  test("a transcript tool call with no string status is recorded as ok", () => {
    // Cast through `unknown`: the typed `ShareToolCall` requires `status`, which is exactly the
    // guarantee an untrusted share file does not give.
    const base = shareWith({ kind: "transcript" });
    const share = {
      ...base,
      body: {
        ...base.body,
        toolCalls: [
          { toolId: "gmail_get", service: "gmail", params: { id: "1" } },
          { toolId: "slack_search", service: "slack", status: 500 },
          { toolId: "notion_get", service: "notion", status: "error" },
        ],
      },
    } as unknown as ShareFile;
    expect(stepsFromShare(share).steps.map((s) => s.status)).toEqual(["ok", "ok", "error"]);
  });
});

describe("hasSafeParamsShape — nested values", () => {
  test("null is a legal nested VALUE (only the root must be an object)", () => {
    expect(hasSafeParamsShape({ cursor: null, page: { next: null } })).toBe(true);
    // Control: the same null as the ROOT is still refused.
    expect(hasSafeParamsShape(null)).toBe(false);
  });

  test("a function anywhere in the tree is refused — params must be plain data", () => {
    expect(hasSafeParamsShape({ fn: () => 1 })).toBe(false);
    expect(hasSafeParamsShape({ a: { b: [1, { c: () => 2 }] } })).toBe(false);
    // Control: the same shape with the function replaced by data passes.
    expect(hasSafeParamsShape({ a: { b: [1, { c: 2 }] } })).toBe(true);
  });
});
