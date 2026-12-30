import { describe, expect, test } from "bun:test";
import {
  carryRegions,
  decodeRegions,
  encodeRegions,
  guarddutyRegions,
  type RegionMemory,
  turnOrder,
  unreadRegion,
} from "./region-state.ts";
import { DETECTOR, findingId } from "./testing/findings.ts";

const NOW = Date.parse("2026-12-30T09:00:00Z");
const HOUR = 3_600_000;
const region = (over: Partial<RegionMemory> = {}): RegionMemory => ({
  region: "eu-west-1",
  state: "read",
  detectorId: DETECTOR,
  detectorMs: NOW - HOUR,
  completeMs: NOW - 10,
  wholeMs: NOW - 2 * HOUR,
  attemptMs: NOW - 10,
  afterId: findingId(3),
  name: over.region ?? "eu-west-1",
  ...over,
});

describe("the cursor", () => {
  test("gives back what was written", () => {
    const memory = [region(), region({ region: null, name: "us-east-1", state: "cut" })];
    expect(decodeRegions(encodeRegions(memory), NOW)).toEqual(memory);
    expect(encodeRegions(memory)).toStartWith("nimbus-gd1:");
    expect(decodeRegions(encodeRegions([]), NOW)).toEqual([]);
  });

  test("no cursor, one of another connector or a broken one is no memory", () => {
    for (const cursor of [null, "", "nimbus-ghsec1:e30", "nimbus-gd1:%%%"]) {
      expect(decodeRegions(cursor, NOW)).toBeNull();
    }
  });

  test.each<[string, Partial<Record<keyof RegionMemory, unknown>>]>([
    ["a state nobody knows", { state: "fine" }],
    ["a time in the future", { completeMs: NOW + 1 }],
    ["a time that is none", { wholeMs: "yesterday" }],
    ["a detector that could be an option", { detectorId: "--debug" }],
    ["read, but never whole", { completeMs: null }],
    ["a last id that is none", { afterId: "../x" }],
    ["a name that is no Region", { name: "\u001b[2J" }],
  ])("%s costs that Region its memory, and only that one", (_name, damage) => {
    const good = region({ region: "us-east-1", name: "us-east-1" });
    const cursor = encodeRegions([region(damage as Partial<RegionMemory>), good]);
    expect(decodeRegions(cursor, NOW)).toEqual([unreadRegion("eu-west-1"), good]);
  });

  test("an entry whose Region is no Region is left out", () => {
    expect(decodeRegions(encodeRegions([region({ region: "--debug" })]), NOW)).toEqual([]);
  });
});

describe("carryRegions", () => {
  test("keeps what is known, in the order of the settings, and forgets what is no longer named", () => {
    const eu = region();
    const us = region({ region: "us-east-1" });
    expect(carryRegions([us, eu], ["eu-west-1", "ap-south-1"])).toEqual([
      eu,
      unreadRegion("ap-south-1"),
    ]);
  });

  test("no Region named is the profile's own", () => {
    expect(carryRegions(null, [])).toEqual([unreadRegion(null)]);
    const own = region({ region: null });
    expect(carryRegions([own, region()], [])).toEqual([own]);
  });
});

test("the Region tried longest ago comes first, one never tried before all", () => {
  const at = (name: string, attemptMs: number | null) => region({ region: name, attemptMs });
  expect(
    turnOrder([at("a", 5), at("b", null), at("c", 1), at("d", null)]).map((r) => r.region),
  ).toEqual(["b", "d", "c", "a"]);
});

describe("guarddutyRegions, for the reports", () => {
  test("says of each Region in the settings how it stands", () => {
    const cursor = encodeRegions([
      region(),
      region({ region: "us-east-1", state: "not_allowed", completeMs: null }),
      region({ region: "us-west-2", state: "no_detector", completeMs: null, detectorId: null }),
    ]);
    expect(
      guarddutyRegions(cursor, ["eu-west-1", "us-east-1", "us-west-2", "ap-south-1"], NOW),
    ).toEqual([
      { name: "eu-west-1", state: "read", readMs: NOW - 10 },
      { name: "us-east-1", state: "not_allowed", readMs: null },
      { name: "us-west-2", state: "no_detector", readMs: null },
      { name: "ap-south-1", state: "not_read_yet", readMs: null },
    ]);
  });

  test("a read of more than 48 hours ago is old, whole or cut", () => {
    const old = { completeMs: NOW - 48 * HOUR - 1, wholeMs: null };
    const of = (over: Partial<RegionMemory>) =>
      guarddutyRegions(encodeRegions([region(over)]), ["eu-west-1"], NOW)[0]?.state;
    expect(of(old)).toBe("old");
    expect(of({ ...old, state: "cut" })).toBe("old");
    expect(of({ ...old, state: "unreadable" })).toBe("old");
    expect(of({ ...old, state: "failed" })).toBe("failed");
    expect(of({ completeMs: NOW - 48 * HOUR })).toBe("read");
  });

  test("a Region without GuardDuty was last asked long ago", () => {
    const none = { state: "no_detector", detectorId: null, completeMs: null } as const;
    const cursor = encodeRegions([region({ ...none, attemptMs: NOW - 49 * HOUR })]);
    expect(guarddutyRegions(cursor, ["eu-west-1"], NOW)).toEqual([
      { name: "eu-west-1", state: "old", readMs: null },
    ]);
  });

  test("the profile's own Region has the name the last run found, or none", () => {
    const own = encodeRegions([region({ region: null, name: "eu-central-1" })]);
    expect(guarddutyRegions(own, [], NOW)).toEqual([
      { name: "eu-central-1", state: "read", readMs: NOW - 10 },
    ]);
    expect(guarddutyRegions(null, [], NOW)).toEqual([
      { name: null, state: "not_read_yet", readMs: null },
    ]);
  });
});
