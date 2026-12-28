import { describe, expect, test } from "bun:test";
import {
  decodeTeamsSyncCursor,
  encodeTeamsSyncCursor,
  initialCursor,
  type TeamsSyncCursorV1,
} from "./cursor.ts";
import { encodeRaw } from "./testing/cursor.test-helpers.ts";

// ─── teamsCursorPairsEntriesOk guards (L50, L54, L58) ────────────────────────

describe("decodeTeamsSyncCursor — pairs array guards", () => {
  // L50: pairs is not an array
  test("pairs is not an array → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: "not-array",
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  test("pairs is null → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: null,
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L54: pair entry is null
  test("pairs contains null entry → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [null],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L54: pair entry is not an object (string)
  test("pairs contains string entry → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: ["string-pair"],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L54: pair entry is an array
  test("pairs contains array entry → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [["t1", "c1"]],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L58: teamId is not a string
  test("pair entry with non-string teamId → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [{ teamId: 42, channelId: "c1" }],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L58: channelId is not a string
  test("pair entry with non-string channelId → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [{ teamId: "t1", channelId: null }],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L58: both missing
  test("pair entry missing both teamId and channelId → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [{}],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });
});

// ─── pairIdx guard (L120) ─────────────────────────────────────────────────────

describe("decodeTeamsSyncCursor — pairIdx guard", () => {
  // L120: typeof pairIdx !== "number"
  test("pairIdx is a string → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: "0",
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L120: !Number.isInteger (float)
  test("pairIdx is a float → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0.5,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L120: pairIdx < 0
  test("pairIdx is negative → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: -1,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });
});

// ─── teamsCursorDeltaValuesOk guards (L66, L70) ───────────────────────────────

describe("decodeTeamsSyncCursor — deltaByKey guards", () => {
  // L66: deltaByKey is null
  test("deltaByKey is null → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: null,
        }),
      ),
    ).toBeUndefined();
  });

  // L66: typeof deltaByKey !== "object" (string)
  test("deltaByKey is a string → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: "not-an-object",
        }),
      ),
    ).toBeUndefined();
  });

  // L66: Array.isArray(deltaByKey)
  test("deltaByKey is an array → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: ["delta-entry"],
        }),
      ),
    ).toBeUndefined();
  });

  // L70: value is not null and not a string (number)
  test("deltaByKey value is a number → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: { key1: 42 },
        }),
      ),
    ).toBeUndefined();
  });

  // L70: value is boolean
  test("deltaByKey value is a boolean → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: { key1: true },
        }),
      ),
    ).toBeUndefined();
  });

  // L70: value is an object
  test("deltaByKey value is an object → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: { key1: {} },
        }),
      ),
    ).toBeUndefined();
  });

  // Valid: empty deltaByKey is accepted
  test("empty deltaByKey → valid cursor", () => {
    const c: TeamsSyncCursorV1 = { ...initialCursor(), deltaByKey: {} };
    expect(decodeTeamsSyncCursor(encodeTeamsSyncCursor(c))).toEqual(c);
  });

  // Valid: deltaByKey with mixed null/string values
  test("deltaByKey with mixed null and string values → valid cursor", () => {
    const c: TeamsSyncCursorV1 = {
      ...initialCursor(),
      deltaByKey: { a: "2026-01-01T00:00:00Z", b: null },
    };
    expect(decodeTeamsSyncCursor(encodeTeamsSyncCursor(c))).toEqual(c);
  });
});
