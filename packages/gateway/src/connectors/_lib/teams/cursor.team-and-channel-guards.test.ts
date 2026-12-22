import { describe, expect, test } from "bun:test";
import { decodeTeamsSyncCursor } from "./cursor.ts";
import { encodeRaw } from "./testing/cursor.test-helpers.ts";

// ─── teamsCursorTeamsEntriesOk guards (L34, L38, L42) ────────────────────────

describe("decodeTeamsSyncCursor — teams array guards", () => {
  // L34: teams is not an array
  test("teams is not an array → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: "not-array",
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  test("teams is null → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: null,
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L38: element is null
  test("teams contains null entry → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [null],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L38: element is not an object (string)
  test("teams contains string entry → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: ["team-string"],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L38: element is an array (Array.isArray check)
  test("teams contains array entry → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [["nested"]],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L42: id is not a string
  test("teams entry with non-string id → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [{ id: 42 }],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L42: id is empty string
  test("teams entry with empty string id → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [{ id: "" }],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L42: id is missing
  test("teams entry with missing id → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [{}],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });
});

// ─── teamsNext guard (L93) ────────────────────────────────────────────────────

describe("decodeTeamsSyncCursor — teamsNext guard", () => {
  // L93: teamsNext !== null && typeof teamsNext !== "string"
  test("teamsNext is a number → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: 123,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  test("teamsNext is false → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: false,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  test("teamsNext is an object → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: {},
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });
});

// ─── channelTeamIdx guard (L97-L100) ─────────────────────────────────────────

describe("decodeTeamsSyncCursor — channelTeamIdx guard", () => {
  // L97: typeof channelTeamIdx !== "number"
  test("channelTeamIdx is a string → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: "zero",
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L98: !Number.isInteger (float)
  test("channelTeamIdx is a float → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 1.5,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L99: channelTeamIdx < 0
  test("channelTeamIdx is negative → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: -1,
          channelsByTeam: {},
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });
});

// ─── channelsByTeam guard (L105-L110) ────────────────────────────────────────

describe("decodeTeamsSyncCursor — channelsByTeam guard", () => {
  // L105: channelsByTeam is null
  test("channelsByTeam is null → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: null,
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L106: typeof channelsByTeam !== "object" (string)
  test("channelsByTeam is a string → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: "not-an-object",
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  // L108: Array.isArray(channelsByTeam)
  test("channelsByTeam is an array → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: ["chan-a"],
          chanNext: null,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });
});

// ─── chanNext guard (L113) ────────────────────────────────────────────────────

describe("decodeTeamsSyncCursor — chanNext guard", () => {
  // L113: chanNext !== null && typeof chanNext !== "string"
  test("chanNext is a number → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: 0,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  test("chanNext is true → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: true,
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });

  test("chanNext is an array → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "teams",
          teams: [],
          teamsNext: null,
          channelTeamIdx: 0,
          channelsByTeam: {},
          chanNext: [],
          pairs: [],
          pairIdx: 0,
          deltaByKey: {},
        }),
      ),
    ).toBeUndefined();
  });
});
