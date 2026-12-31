import { describe, expect, test } from "bun:test";
import {
  decodeHubRegions,
  encodeHubRegions,
  type HubRegionMemory,
  hubRegions,
  unreadHubRegion,
} from "./hub-region-state.ts";

const NOW = Date.parse("2026-12-30T09:00:00Z");
const HOUR = 3_600_000;
const region = (over: Partial<HubRegionMemory> = {}): HubRegionMemory => ({
  region: "eu-west-1",
  state: "read",
  lowestWhole: "medium",
  unreadable: 0,
  readMs: NOW - 10,
  attemptMs: NOW - 10,
  name: over.region ?? "eu-west-1",
  ...over,
});

describe("the cursor", () => {
  test("gives back what was written", () => {
    const memory = [
      region(),
      region({ region: null, name: "us-east-1", state: "cut", lowestWhole: null, unreadable: 3 }),
    ];
    expect(encodeHubRegions(memory)).toStartWith("nimbus-hub1:");
    expect(decodeHubRegions(encodeHubRegions(memory), NOW)).toEqual(memory);
    for (const other of [null, "", "nimbus-gd1:e30", "nimbus-hub1:%%%"]) {
      expect(decodeHubRegions(other, NOW)).toBeNull();
    }
  });

  test.each<[string, Partial<Record<keyof HubRegionMemory, unknown>>]>([
    ["a state nobody knows", { state: "fine" }],
    ["a severity nobody knows", { lowestWhole: "low" }],
    ["a number of findings that is none", { unreadable: -1 }],
    ["a time in the future", { readMs: NOW + 1 }],
    ["a time that is none", { attemptMs: "yesterday" }],
    ["read, but never", { readMs: null }],
    ["a name that is no Region", { name: "\u001b[2J" }],
  ])("%s costs that Region its memory, and only that one", (_name, damage) => {
    const good = region({ region: "us-east-1" });
    const cursor = encodeHubRegions([region(damage as Partial<HubRegionMemory>), good]);
    expect(decodeHubRegions(cursor, NOW)).toEqual([unreadHubRegion("eu-west-1"), good]);
  });

  test("an entry whose Region is no Region is left out", () => {
    expect(decodeHubRegions(encodeHubRegions([region({ region: "--debug" })]), NOW)).toEqual([]);
  });
});

describe("hubRegions, for the reports", () => {
  const of = (over: Partial<HubRegionMemory>) =>
    hubRegions(encodeHubRegions([region(over)]), ["eu-west-1"], NOW)[0];

  test("says of each Region in the settings how it stands", () => {
    const cursor = encodeHubRegions([
      region({ state: "cut", lowestWhole: "critical", unreadable: 2 }),
      region({ region: "us-east-1", state: "not_allowed", lowestWhole: null, readMs: null }),
    ]);
    expect(hubRegions(cursor, ["eu-west-1", "us-east-1", "ap-south-1"], NOW)).toEqual([
      {
        name: "eu-west-1",
        state: "cut",
        readMs: NOW - 10,
        lowestWhole: "critical",
        unreadable: 2,
      },
      { name: "us-east-1", state: "not_allowed", readMs: null, lowestWhole: null, unreadable: 0 },
      { name: "ap-south-1", state: "not_read_yet", readMs: null, lowestWhole: null, unreadable: 0 },
    ]);
  });

  test("an answer of more than 48 hours ago is old, one without Security Hub too", () => {
    const old = { readMs: NOW - 48 * HOUR - 1 };
    for (const state of ["read", "cut", "unreadable"] as const) {
      expect(of({ ...old, state })?.state).toBe("old");
    }
    expect(of({ ...old, state: "failed" })?.state).toBe("failed");
    expect(of({ readMs: NOW - 48 * HOUR })?.state).toBe("read");
    const none = { state: "not_enabled", readMs: null, lowestWhole: null } as const;
    expect(of({ ...none, attemptMs: NOW - 49 * HOUR })?.state).toBe("old");
    expect(of(none)?.state).toBe("not_enabled");
  });
});
