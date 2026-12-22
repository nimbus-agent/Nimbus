import { describe, expect, test } from "bun:test";
import type { RecipeStep } from "./recipe.ts";
import { MAX_REPLAY_STEPS, replayRecipe, type ToolRunOutcome } from "./recipe-runner.ts";

function step(tool: string, status = "ok", params: unknown = {}): RecipeStep {
  return {
    stepId: `step-x`,
    tool,
    service: tool.split("_")[0] ?? "svc",
    params,
    status,
    dependsOn: [],
  };
}

describe("replayRecipe — per-step classification", () => {
  const readOnly = (t: string) => t.endsWith("_get") || t.endsWith("_list");

  test("non-read tool → skipped-non-read, executor NEVER called", async () => {
    let calls = 0;
    const report = await replayRecipe("s1", [step("file_delete")], {
      isReadOnly: readOnly,
      run: async () => {
        calls++;
        return { kind: "ran", ok: true };
      },
    });
    expect(report.steps[0]?.status).toBe("skipped-non-read");
    expect(calls).toBe(0);
  });

  test("unavailable → missing-connector (detail = service)", async () => {
    const report = await replayRecipe("s1", [step("gmail_get")], {
      isReadOnly: readOnly,
      run: async () => ({ kind: "unavailable" }),
    });
    expect(report.steps[0]?.status).toBe("missing-connector");
    expect(report.steps[0]?.detail).toBe("gmail");
  });

  test("threw → error (detail = message)", async () => {
    const report = await replayRecipe("s1", [step("gmail_get")], {
      isReadOnly: readOnly,
      run: async () => ({ kind: "threw", message: "boom" }),
    });
    expect(report.steps[0]?.status).toBe("error");
    expect(report.steps[0]?.detail).toBe("boom");
  });

  test("ran ok + original ok → match; ran ok + original error → diverged", async () => {
    const ran: ToolRunOutcome = { kind: "ran", ok: true };
    const r1 = await replayRecipe("s1", [step("gmail_get", "ok")], {
      isReadOnly: readOnly,
      run: async () => ran,
    });
    expect(r1.steps[0]?.status).toBe("match");
    const r2 = await replayRecipe("s1", [step("gmail_get", "error")], {
      isReadOnly: readOnly,
      run: async () => ran,
    });
    expect(r2.steps[0]?.status).toBe("diverged");
    // Reverse divergence: original ok but replay returns error → diverged
    const r3 = await replayRecipe("s1", [step("gmail_get", "ok")], {
      isReadOnly: readOnly,
      run: async () => ({ kind: "ran", ok: false }),
    });
    expect(r3.steps[0]?.status).toBe("diverged");
  });

  test("non-object params → skipped-invalid-params, executor NEVER called", async () => {
    let calls = 0;
    const report = await replayRecipe("s1", [step("gmail_get", "ok", ["not", "an", "object"])], {
      isReadOnly: readOnly,
      run: async () => {
        calls++;
        return { kind: "ran", ok: true };
      },
    });
    expect(report.steps[0]?.status).toBe("skipped-invalid-params");
    expect(calls).toBe(0);
  });

  test("prototype-pollution key in params → skipped-invalid-params, executor NEVER called", async () => {
    let calls = 0;
    // JSON.parse is how a share file's params actually arrive, and it creates `__proto__` as an
    // OWN property — an object literal would not, so the literal would not reproduce the bug.
    const polluted: unknown = JSON.parse('{"id":"1","__proto__":{"isAdmin":true}}');
    const report = await replayRecipe("s1", [step("gmail_get", "ok", polluted)], {
      isReadOnly: readOnly,
      run: async () => {
        calls++;
        return { kind: "ran", ok: true };
      },
    });
    expect(report.steps[0]?.status).toBe("skipped-invalid-params");
    expect(calls).toBe(0);
  });

  // The guard forbids THREE own-property names (FORBIDDEN_PARAM_KEYS), not just `__proto__` — the
  // above test alone leaves `constructor` and `prototype` unexercised. Parameterised so all three
  // share one assertion shape and a regression on any of them is unambiguous about which key broke.
  test.each([
    ["__proto__", '{"id":"1","__proto__":{"isAdmin":true}}'],
    ["constructor", '{"id":"1","constructor":{"isAdmin":true}}'],
    ["prototype", '{"id":"1","prototype":{"isAdmin":true}}'],
  ])(
    "forbidden key %s anywhere in params → skipped-invalid-params, executor NEVER called",
    async (_label, json) => {
      let calls = 0;
      // JSON.parse, not an object literal — see the comment on the `__proto__`-only test above for
      // why that distinction matters for `__proto__` specifically; kept consistent for all three.
      const polluted: unknown = JSON.parse(json);
      const report = await replayRecipe("s1", [step("gmail_get", "ok", polluted)], {
        isReadOnly: readOnly,
        run: async () => {
          calls++;
          return { kind: "ran", ok: true };
        },
      });
      expect(report.steps[0]?.status).toBe("skipped-invalid-params");
      expect(calls).toBe(0);
    },
  );

  test("params tree deeper than MAX_PARAM_DEPTH → skipped-invalid-params, executor NEVER called", async () => {
    let calls = 0;
    // MAX_PARAM_DEPTH is 32; nest one level past it so it is the walk's depth ceiling — not a
    // forbidden key — that triggers the rejection.
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 33; i++) {
      deep = { nested: deep };
    }
    const report = await replayRecipe("s1", [step("gmail_get", "ok", deep)], {
      isReadOnly: readOnly,
      run: async () => {
        calls++;
        return { kind: "ran", ok: true };
      },
    });
    expect(report.steps[0]?.status).toBe("skipped-invalid-params");
    expect(calls).toBe(0);
  });

  test("undefined params are valid — a no-argument read tool still runs", async () => {
    let received: unknown = "never called";
    // Built inline, not via `step()`: that helper defaults `params` to `{}`, so passing
    // `undefined` through it would never exercise the absent-params case.
    const noParams: RecipeStep = {
      stepId: "step-x",
      tool: "gmail_get",
      service: "gmail",
      params: undefined,
      status: "ok",
      dependsOn: [],
    };
    const report = await replayRecipe("s1", [noParams], {
      isReadOnly: readOnly,
      run: async (_tool, params) => {
        received = params;
        return { kind: "ran", ok: true };
      },
    });
    expect(report.steps[0]?.status).toBe("match");
    expect(received).toBeUndefined();
  });

  test.each([
    ["null", null],
    ["a string", "gimme"],
    ["a number", 42],
  ])("%s as the params root → skipped-invalid-params, executor NEVER called", async (_label, p) => {
    let calls = 0;
    const report = await replayRecipe("s1", [step("gmail_get", "ok", p)], {
      isReadOnly: readOnly,
      run: async () => {
        calls++;
        return { kind: "ran", ok: true };
      },
    });
    expect(report.steps[0]?.status).toBe("skipped-invalid-params");
    expect(calls).toBe(0);
  });

  test("an array nested INSIDE params is legal — a list of ids still runs", async () => {
    const report = await replayRecipe("s1", [step("gmail_get", "ok", { ids: ["a", "b"] })], {
      isReadOnly: readOnly,
      run: async () => ({ kind: "ran", ok: true }),
    });
    expect(report.steps[0]?.status).toBe("match");
  });

  test("a nested prototype-pollution key → skipped-invalid-params", async () => {
    const nested: unknown = JSON.parse('{"filter":{"deep":{"__proto__":{"isAdmin":true}}}}');
    let calls = 0;
    const report = await replayRecipe("s1", [step("gmail_get", "ok", nested)], {
      isReadOnly: readOnly,
      run: async () => {
        calls++;
        return { kind: "ran", ok: true };
      },
    });
    expect(report.steps[0]?.status).toBe("skipped-invalid-params");
    expect(calls).toBe(0);
  });

  test("summary tallies each category and total", async () => {
    const steps = [step("file_delete"), step("gmail_get", "ok"), step("slack_list", "ok")];
    const report = await replayRecipe("s1", steps, {
      isReadOnly: readOnly,
      run: async (tool) =>
        tool === "gmail_get" ? { kind: "ran", ok: true } : { kind: "unavailable" },
    });
    expect(report.summary).toEqual({
      total: 3,
      match: 1,
      diverged: 0,
      missingConnector: 1,
      skippedNonRead: 1,
      skippedInvalidParams: 0,
      error: 0,
      capped: 0,
    });
  });

  // A share file is untrusted input and its step array is unbounded, so one file could otherwise
  // drive unlimited outbound calls on the owner's credentials. The excess is REPORTED, never
  // silently dropped — a truncated replay that looks complete is its own defect.
  test("caps the number of executed steps and reports the excess", async () => {
    const steps = Array.from({ length: MAX_REPLAY_STEPS + 5 }, (_, i) => ({
      stepId: `step-${i + 1}`,
      tool: "gmail_get",
      service: "gmail",
      params: {},
      status: "ok",
      dependsOn: [],
    }));
    let runs = 0;
    const report = await replayRecipe("s1", steps, {
      isReadOnly: () => true,
      run: async () => {
        runs++;
        return { kind: "ran", ok: true };
      },
    });
    expect(runs).toBe(MAX_REPLAY_STEPS);
    expect(report.summary.total).toBe(MAX_REPLAY_STEPS);
    expect(report.summary.capped).toBe(5);
  });
});
