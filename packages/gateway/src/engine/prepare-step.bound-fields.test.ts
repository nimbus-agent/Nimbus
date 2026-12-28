import { describe, expect, test } from "bun:test";
import { synthBound } from "../connectors/connector-writes/bound-fixtures.test-helpers.ts";
import { boundInputRefusal, injectBoundFields, PREPARE_REFUSALS } from "./prepare-step.ts";
import { ACTION, BOUND } from "./testing/prepare-step.test-helpers.ts";
import type { PlannedAction } from "./types.ts";

describe("boundInputRefusal", () => {
  test("a clean object input passes", () => {
    expect(boundInputRefusal(BOUND, ACTION)).toBeUndefined();
  });

  test("a flat payload input passes too", () => {
    expect(
      boundInputRefusal(BOUND, { type: "iac.terraform.apply", payload: { dir: "p" } }),
    ).toBeUndefined();
  });

  test("no payload at all: the input is {} and passes", () => {
    expect(boundInputRefusal(BOUND, { type: "iac.terraform.apply" })).toBeUndefined();
  });

  test("a non-object input is refused", () => {
    const a: PlannedAction = { type: "iac.terraform.apply", payload: { input: "x" } };
    expect(boundInputRefusal(BOUND, a)).toBe(PREPARE_REFUSALS.notObject);
  });

  test("a bound field at the payload root (beside input) is refused", () => {
    const a: PlannedAction = {
      type: "iac.terraform.apply",
      payload: { planDigest: "forged", input: { dir: "prod" } },
    };
    expect(boundInputRefusal(BOUND, a)).toBe(PREPARE_REFUSALS.callerBound);
  });

  test("a bound field inside payload.input is refused", () => {
    const a: PlannedAction = {
      type: "iac.terraform.apply",
      payload: { input: { dir: "prod", planDigest: "forged" } },
    };
    expect(boundInputRefusal(BOUND, a)).toBe(PREPARE_REFUSALS.callerBound);
  });

  test("a flat payload carrying a bound field is refused", () => {
    const a: PlannedAction = {
      type: "iac.terraform.apply",
      payload: { dir: "p", planDigest: "x" },
    };
    expect(boundInputRefusal(BOUND, a)).toBe(PREPARE_REFUSALS.callerBound);
  });

  test("a bound field that is falsy or empty still counts (own key, not truthiness)", () => {
    const a: PlannedAction = {
      type: "iac.terraform.apply",
      payload: { input: { planDigest: "" } },
    };
    expect(boundInputRefusal(BOUND, a)).toBe(PREPARE_REFUSALS.callerBound);
  });

  test("an own __proto__ key named as a bound field counts", () => {
    const bound = {
      ...BOUND,
      binds: [{ field: "__proto__", from: () => "x" }],
    };
    const payload = JSON.parse('{"input":{"dir":"p","__proto__":"x"}}') as Record<string, unknown>;
    expect(boundInputRefusal(bound, { type: "iac.terraform.apply", payload })).toBe(
      PREPARE_REFUSALS.callerBound,
    );
  });

  test("an input over the row's cap is refused; at the cap it passes", () => {
    const small = synthBound({ maxInputBytes: JSON.stringify({ dir: "prod" }).length });
    expect(boundInputRefusal(small, ACTION)).toBeUndefined();
    const tiny = synthBound({ maxInputBytes: 5 });
    expect(boundInputRefusal(tiny, ACTION)).toBe(PREPARE_REFUSALS.inputTooLarge);
  });

  test("an input that cannot be serialised is over every cap", () => {
    const input: Record<string, unknown> = { dir: "p" };
    input["self"] = input;
    const a: PlannedAction = { type: "iac.terraform.apply", payload: { input } };
    expect(boundInputRefusal(BOUND, a)).toBe(PREPARE_REFUSALS.inputTooLarge);
  });
});

describe("injectBoundFields", () => {
  const values = { planDigest: "sha256:abc123" };

  test("nested: the value lands in payload.input; routing keys survive; the original is untouched", () => {
    const out = injectBoundFields(ACTION, BOUND.binds, values);
    expect(out.payload).toEqual({
      mcpToolId: "iac_synth_apply",
      input: { dir: "prod", planDigest: "sha256:abc123" },
    });
    expect(ACTION.payload).toEqual({ mcpToolId: "iac_synth_apply", input: { dir: "prod" } });
  });

  test("flat: the value lands at the payload root", () => {
    const out = injectBoundFields({ type: "t", payload: { dir: "prod" } }, BOUND.binds, values);
    expect(out.payload).toEqual({ dir: "prod", planDigest: "sha256:abc123" });
  });

  test("no payload: the value lands in a fresh flat payload", () => {
    expect(injectBoundFields({ type: "t" }, BOUND.binds, values).payload).toEqual(values);
  });

  test("a bound key at BOTH levels is stripped and replaced by the gateway's value", () => {
    const a: PlannedAction = {
      type: "t",
      payload: { planDigest: "forged-root", input: { dir: "p", planDigest: "forged-in" } },
    };
    const out = injectBoundFields(a, BOUND.binds, values);
    expect(out.payload).toEqual({ input: { dir: "p", planDigest: "sha256:abc123" } });
  });

  test("a non-object input is not treated as the tool input: the flat shape is used", () => {
    const out = injectBoundFields({ type: "t", payload: { input: "x" } }, BOUND.binds, values);
    expect(out.payload).toEqual({ input: "x", planDigest: "sha256:abc123" });
  });

  test("a value the step did not produce throws", () => {
    expect(() => injectBoundFields(ACTION, BOUND.binds, {})).toThrow("prepare step");
  });

  test("an own __proto__ key is data, never a prototype", () => {
    const payload = JSON.parse('{"input":{"dir":"p","__proto__":{"polluted":true}}}') as Record<
      string,
      unknown
    >;
    const bound = { ...BOUND, binds: [{ field: "__proto__", from: () => "x" }] };
    const out = injectBoundFields({ type: "t", payload }, bound.binds, { ["__proto__"]: "x" });
    const input = (out.payload as { input: Record<string, unknown> }).input;
    expect(Object.getPrototypeOf(input)).toBe(Object.prototype);
    expect(Object.hasOwn(input, "__proto__")).toBe(true);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});

describe("boundInputRefusal: the row's input hook (D1c)", () => {
  test("the hook's reason is the refusal, after the cap, and before any read", () => {
    const calls: unknown[] = [];
    const b = synthBound({
      inputRefusal: (input) => {
        calls.push(input);
        return "hook: too many files";
      },
    });
    expect(boundInputRefusal(b, ACTION)).toBe("hook: too many files");
    expect(calls).toEqual([{ dir: "prod" }]);
  });

  test("the hook runs last: a caller-bound field or an over-cap input is refused first", () => {
    let ran = false;
    const b = synthBound({
      maxInputBytes: 5,
      inputRefusal: () => {
        ran = true;
        return "hook";
      },
    });
    expect(boundInputRefusal(b, ACTION)).toBe(PREPARE_REFUSALS.inputTooLarge);
    const forged: PlannedAction = {
      type: "iac.terraform.apply",
      payload: { input: { dir: "p", planDigest: "x" } },
    };
    expect(boundInputRefusal(b, forged)).toBe(PREPARE_REFUSALS.callerBound);
    expect(ran).toBe(false);
  });

  test("a hook that returns undefined passes; one that throws or returns a non-string refuses (fail closed)", () => {
    expect(
      boundInputRefusal(synthBound({ inputRefusal: () => undefined }), ACTION),
    ).toBeUndefined();
    const throwing = synthBound({
      inputRefusal: () => {
        throw new Error("secret detail");
      },
    });
    expect(boundInputRefusal(throwing, ACTION)).toBe(PREPARE_REFUSALS.notObject);
    const odd = synthBound({ inputRefusal: () => 5 as unknown as string });
    expect(boundInputRefusal(odd, ACTION)).toBe(PREPARE_REFUSALS.notObject);
  });

  test("a row with no hook behaves as before", () => {
    expect(boundInputRefusal(BOUND, ACTION)).toBeUndefined();
  });
});
