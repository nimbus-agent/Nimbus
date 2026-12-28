import { describe, expect, test } from "bun:test";
import { ROLLOUT_MAX_VARIATIONS, selectLaunchdarklyRollout } from "./flags.ts";
import { fieldMap, ldState, mcp, rowOf } from "./testing/c3-templates.test-helpers.ts";
import { BEFORE_STATE_MAX_FIELDS } from "./types.ts";

describe("C3 rollout guard (fail closed)", () => {
  const guard = rowOf("launchdarkly_flag_rollout_set").before?.guard;
  if (guard === undefined) throw new Error("the rollout row has no guard");
  const reply = mcp(ldState());
  const w = (...ids: string[]) => ({
    weights: ids.map((variationId) => ({ variationId, percent: 100 / ids.length })),
  });

  test("it has one fixed reason and applies to every call", () => {
    expect(guard.reason).toBe(
      "name every variation of the flag, by id from launchdarkly_flag_state_get",
    );
    expect(guard.appliesTo(w("v-a"), undefined)).toBe(true);
    expect(guard.appliesTo({}, undefined)).toBe(true);
  });

  test("a request naming every variation exactly once is allowed", () => {
    expect(guard.allows(reply, w("v-a", "v-b"), undefined, undefined)).toBe(true);
    expect(guard.allows(ldState(), w("v-b", "v-a"), undefined, undefined)).toBe(true);
  });

  test("an omitted variation, an unknown id and a duplicate id are each refused", () => {
    expect(guard.allows(reply, w("v-a"), undefined, undefined)).toBe(false);
    expect(guard.allows(reply, w("v-a", "v-zzz"), undefined, undefined)).toBe(false);
    expect(guard.allows(reply, w("v-a", "v-b", "v-zzz"), undefined, undefined)).toBe(false);
    expect(guard.allows(reply, w("v-a", "v-a"), undefined, undefined)).toBe(false);
    expect(guard.allows(reply, w("v-a", "v-a", "v-b"), undefined, undefined)).toBe(false);
  });

  test("ids that differ by case or whitespace are different ids and are refused", () => {
    expect(guard.allows(reply, w("V-A", "v-b"), undefined, undefined)).toBe(false);
    expect(guard.allows(reply, w("v-a ", "v-b"), undefined, undefined)).toBe(false);
    expect(guard.allows(reply, w(" v-a", "v-b"), undefined, undefined)).toBe(false);
    expect(guard.allows(reply, w("v-a", "v-A"), undefined, undefined)).toBe(false);
  });

  test("a 0% variation is allowed and shown", () => {
    const ask = {
      weights: [
        { variationId: "v-a", percent: 0 },
        { variationId: "v-b", percent: 100 },
      ],
    };
    expect(guard.allows(reply, ask, undefined, undefined)).toBe(true);
    const f = fieldMap(selectLaunchdarklyRollout(reply, ask));
    expect(f["Control (v-a)"]).toBe("now 50% -> 0%");
    expect(f["Total in this request"]).toBe("100%");
  });

  test("a failed or unreadable read, or a malformed request, is refused", () => {
    expect(guard.allows(undefined, w("v-a", "v-b"), undefined, undefined)).toBe(false);
    expect(guard.allows("nope", w("v-a", "v-b"), undefined, undefined)).toBe(false);
    expect(guard.allows({ content: [] }, w("v-a", "v-b"), undefined, undefined)).toBe(false);
    for (const weights of [undefined, "x", [], [null], [{ variationId: 3 }], [{}]]) {
      expect(guard.allows(reply, { weights }, undefined, undefined), String(weights)).toBe(false);
    }
  });

  test("a flag with no variations, or one whose preview could not list every variation, is refused", () => {
    expect(
      guard.allows(
        ldState("production", (r) => {
          r.variations = [];
          return r;
        }),
        { weights: [{ variationId: "v-a", percent: 100 }] },
        undefined,
        undefined,
      ),
    ).toBe(false);
    const many = ldState("production", (r) => {
      r.variations = Array.from({ length: 20 }, (_, i) => ({
        _id: `v-${String(i)}`,
        name: `N${String(i)}`,
        value: i,
      })) as unknown as typeof r.variations;
      return r;
    });
    const all = {
      weights: Array.from({ length: 20 }, (_, i) => ({
        variationId: `v-${String(i)}`,
        percent: 5,
      })),
    };
    expect(guard.allows(many, all, undefined, undefined)).toBe(false);
  });
});

describe("C3 rollout field cap (nothing the owner needs is cut)", () => {
  const guard = rowOf("launchdarkly_flag_rollout_set").before?.guard;
  if (guard === undefined) throw new Error("the rollout row has no guard");
  const flagWith = (n: number) =>
    ldState("production", (r) => {
      r.variations = Array.from({ length: n }, (_, i) => ({
        _id: `v-${String(i)}`,
        name: `N${String(i)}`,
        value: i,
      })) as unknown as typeof r.variations;
      r.environments.production.fallthrough = { variation: 0 } as never;
      return r;
    });
  const askAll = (n: number) => ({
    weights: Array.from({ length: n }, (_, i) => ({
      variationId: `v-${String(i)}`,
      percent: 1,
    })),
  });

  test("the largest allowed flag lists every variation and every fixed line within the cap", () => {
    expect(ROLLOUT_MAX_VARIATIONS).toBe(15);
    const n = ROLLOUT_MAX_VARIATIONS;
    expect(guard.allows(flagWith(n), askAll(n), undefined, undefined)).toBe(true);
    const fields = selectLaunchdarklyRollout(flagWith(n), askAll(n));
    expect(fields.length).toBeLessThanOrEqual(BEFORE_STATE_MAX_FIELDS);
    const labels = fields.map((f) => f.label);
    for (const fixed of [
      "Total in this request",
      "On now",
      "Off variation",
      "Fallthrough now",
      "Version",
    ]) {
      expect(labels, fixed).toContain(fixed);
    }
    for (let i = 0; i < n; i += 1) {
      expect(labels.some((l) => l.endsWith(`(v-${String(i)})`))).toBe(true);
    }
  });

  test("one variation more is refused", () => {
    const n = ROLLOUT_MAX_VARIATIONS + 1;
    expect(guard.allows(flagWith(n), askAll(n), undefined, undefined)).toBe(false);
  });
});
