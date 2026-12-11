import { describe, expect, test } from "bun:test";

import { envKey, splitEnvState } from "./split-env-state.ts";

const rolled = (extra: Record<string, unknown> = {}) => ({
  killed: false,
  rules: [],
  treatments: [{ name: "on" }, { name: "off" }],
  defaultRule: [{ treatment: "on", size: 100 }],
  ...extra,
});

describe("splitEnvState", () => {
  test("one treatment to everyone, no targeting, full allocation: single", () => {
    expect(splitEnvState(rolled())).toEqual({ killed: false, single: "on" });
    expect(splitEnvState(rolled({ trafficAllocation: 100 }))).toEqual({
      killed: false,
      single: "on",
    });
  });

  test("zero-size buckets left after a ramp still read as one treatment", () => {
    const def = rolled({
      defaultRule: [
        { treatment: "on", size: 100 },
        { treatment: "off", size: 0 },
      ],
    });
    expect(splitEnvState(def)).toEqual({ killed: false, single: "on" });
  });

  test("null optional lists count as empty", () => {
    const def = rolled({
      prerequisites: null,
      rules: null,
      treatments: [{ name: "on", keys: null, segments: null }],
    });
    expect(splitEnvState(def)).toEqual({ killed: false, single: "on" });
  });

  test("killed: everyone gets the default treatment, with or without a default rule", () => {
    expect(splitEnvState({ killed: true })).toEqual({ killed: true, single: null });
    expect(splitEnvState(rolled({ killed: true }))).toEqual({ killed: true, single: null });
  });

  test("targeting or a partial rollout is not one treatment", () => {
    for (const def of [
      rolled({ rules: [{ condition: {} }] }),
      rolled({ treatments: [{ name: "on", keys: ["alice"] }, { name: "off" }] }),
      rolled({ treatments: [{ name: "on", segments: ["employees"] }, { name: "off" }] }),
      rolled({ prerequisites: [{ flagName: "other" }] }),
      rolled({ trafficAllocation: 80 }),
      rolled({
        defaultRule: [
          { treatment: "on", size: 50 },
          { treatment: "off", size: 50 },
        ],
      }),
    ]) {
      expect(splitEnvState(def)).toEqual({ killed: false, single: null });
    }
  });

  test("anything it cannot read is unknown, never a state", () => {
    for (const def of [
      null,
      "x",
      rolled({ killed: "no" }),
      rolled({ rules: "none" }),
      rolled({ treatments: ["on"] }),
      rolled({ treatments: [{ name: "on", keys: "alice" }] }),
      rolled({ prerequisites: {} }),
      rolled({ trafficAllocation: "100" }),
      rolled({ trafficAllocation: 150 }),
      rolled({ defaultRule: undefined }),
      rolled({ defaultRule: [{ treatment: "on", size: 90 }] }),
      rolled({ defaultRule: [{ treatment: "", size: 100 }] }),
      rolled({
        defaultRule: [
          { treatment: "on", size: -1 },
          { treatment: "off", size: 101 },
        ],
      }),
      // Targeting under a key this reducer does not read is never ignored (review I1).
      rolled({ treatments: [{ name: "on", largeSegments: ["big"] }, { name: "off" }] }),
      rolled({ largeSegmentWhitelist: [] }),
      rolled({ prerequisiteFlags: [{ flagName: "x" }] }),
      rolled({ targetingRules: [] }),
      // A malformed later field is not masked by an earlier non-empty list.
      rolled({ rules: [{}], treatments: "bad" }),
    ]) {
      expect(splitEnvState(def)).toBeNull();
    }
  });

  test("fields that carry no targeting are ignored", () => {
    const def = rolled({
      name: "a",
      environment: { id: "e1", name: "P" },
      trafficType: { name: "user" },
      defaultTreatment: "off",
      baselineTreatment: "off",
      creationTime: 1,
      lastUpdateTime: 2,
      lastTrafficReceivedAt: 3,
      flagSets: [],
      impressionsDisabled: false,
      treatments: [{ name: "on", configurations: "{}", description: "d" }, { name: "off" }],
    });
    expect(splitEnvState(def)).toEqual({ killed: false, single: "on" });
  });

  test("envKey names the environment and keeps its id", () => {
    expect(envKey("Production", "env1")).toBe("Production (env1)");
  });
});
