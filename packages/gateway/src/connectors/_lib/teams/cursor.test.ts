import { describe, expect, test } from "bun:test";
import {
  decodeTeamsSyncCursor,
  encodeTeamsSyncCursor,
  initialCursor,
  parseCursor,
  TEAMS_CURSOR_PREFIX,
  type TeamsSyncCursorV1,
} from "./cursor.ts";
import { encodeRaw } from "./testing/cursor.test-helpers.ts";

// A valid complete cursor for round-trip testing.
const validCursor: TeamsSyncCursorV1 = {
  v: 1,
  phase: "teams",
  teams: [{ id: "team-1" }],
  teamsNext: "next-tok",
  channelTeamIdx: 2,
  channelsByTeam: { "team-1": ["chan-a", "chan-b"] },
  chanNext: "ch-tok",
  pairs: [{ teamId: "team-1", channelId: "chan-a" }],
  pairIdx: 0,
  deltaByKey: { "team-1|chan-a": "2026-01-01T00:00:00Z", "team-1|chan-b": null },
};

// ─── TEAMS_CURSOR_PREFIX ──────────────────────────────────────────────────────

describe("TEAMS_CURSOR_PREFIX", () => {
  test("has expected value", () => {
    expect(TEAMS_CURSOR_PREFIX).toBe("nimbus-tms1:");
  });

  test("encoded cursor always starts with prefix", () => {
    expect(encodeTeamsSyncCursor(validCursor).startsWith(TEAMS_CURSOR_PREFIX)).toBe(true);
  });
});

// ─── initialCursor defaults ───────────────────────────────────────────────────

describe("initialCursor()", () => {
  test("returns expected defaults", () => {
    const c = initialCursor();
    expect(c.v).toBe(1);
    expect(c.phase).toBe("teams");
    expect(c.teams).toEqual([]);
    expect(c.teamsNext).toBeNull();
    expect(c.channelTeamIdx).toBe(0);
    expect(c.channelsByTeam).toEqual({});
    expect(c.chanNext).toBeNull();
    expect(c.pairs).toEqual([]);
    expect(c.pairIdx).toBe(0);
    expect(c.deltaByKey).toEqual({});
  });

  test("returns a fresh object each call", () => {
    const a = initialCursor();
    const b = initialCursor();
    a.teams.push({ id: "x" });
    expect(b.teams).toHaveLength(0);
  });
});

// ─── parseCursor ─────────────────────────────────────────────────────────────

describe("parseCursor()", () => {
  test("null → initialCursor()", () => {
    expect(parseCursor(null)).toEqual(initialCursor());
  });

  test("empty string → initialCursor()", () => {
    expect(parseCursor("")).toEqual(initialCursor());
  });

  test("valid encoded cursor → decoded cursor (round-trip)", () => {
    const encoded = encodeTeamsSyncCursor(validCursor);
    expect(parseCursor(encoded)).toEqual(validCursor);
  });

  // L131: isTeamsCursorV1 returns false → falls back to initialCursor()
  test("encoded but structurally invalid payload → initialCursor() fallback", () => {
    const bad = encodeRaw({ v: 1, phase: "teams" /* missing required fields */ });
    expect(parseCursor(bad)).toEqual(initialCursor());
  });

  test("wrong prefix → initialCursor() fallback", () => {
    expect(parseCursor("nimbus-other:eyJ2IjoxfQ")).toEqual(initialCursor());
  });
});

// ─── encodeTeamsSyncCursor / decodeTeamsSyncCursor round-trips ───────────────

describe("encodeTeamsSyncCursor / decodeTeamsSyncCursor — round-trips", () => {
  test("full valid cursor round-trips", () => {
    expect(decodeTeamsSyncCursor(encodeTeamsSyncCursor(validCursor))).toEqual(validCursor);
  });

  test("channels phase", () => {
    const c: TeamsSyncCursorV1 = { ...initialCursor(), phase: "channels" };
    expect(decodeTeamsSyncCursor(encodeTeamsSyncCursor(c))).toEqual(c);
  });

  test("messages phase", () => {
    const c: TeamsSyncCursorV1 = { ...initialCursor(), phase: "messages" };
    expect(decodeTeamsSyncCursor(encodeTeamsSyncCursor(c))).toEqual(c);
  });

  test("null teamsNext and chanNext survive round-trip", () => {
    const c: TeamsSyncCursorV1 = { ...initialCursor(), teamsNext: null, chanNext: null };
    expect(decodeTeamsSyncCursor(encodeTeamsSyncCursor(c))).toEqual(c);
  });

  test("deltaByKey with null value survives round-trip", () => {
    const c: TeamsSyncCursorV1 = {
      ...initialCursor(),
      deltaByKey: { k1: null, k2: "ts" },
    };
    expect(decodeTeamsSyncCursor(encodeTeamsSyncCursor(c))).toEqual(c);
  });

  test("multiple pairs survive round-trip", () => {
    const c: TeamsSyncCursorV1 = {
      ...initialCursor(),
      pairs: [
        { teamId: "t1", channelId: "c1" },
        { teamId: "t2", channelId: "c2" },
      ],
      pairIdx: 1,
    };
    expect(decodeTeamsSyncCursor(encodeTeamsSyncCursor(c))).toEqual(c);
  });
});

// ─── decodeTeamsSyncCursor — top-level shape guards (L78-L86) ────────────────

describe("decodeTeamsSyncCursor — top-level shape guards", () => {
  // L78: o is null
  test("null payload → undefined", () => {
    expect(decodeTeamsSyncCursor(encodeRaw(null))).toBeUndefined();
  });

  // L78: o is not an object (string)
  test("string scalar payload → undefined", () => {
    expect(decodeTeamsSyncCursor(encodeRaw("hello"))).toBeUndefined();
  });

  // L78: Array.isArray(o) → true
  test("array payload → undefined", () => {
    expect(decodeTeamsSyncCursor(encodeRaw([1, 2, 3]))).toBeUndefined();
  });

  // L82: r["v"] !== 1
  test("v = 2 → undefined (wrong version)", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 2,
          phase: "teams",
          teams: [],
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

  test("v missing → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          phase: "teams",
          teams: [],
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

  // L86: phase invalid
  test("unknown phase → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          phase: "unknown",
          teams: [],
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

  test("phase missing → undefined", () => {
    expect(
      decodeTeamsSyncCursor(
        encodeRaw({
          v: 1,
          teams: [],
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

  // Bad prefix / bad base64
  test("wrong prefix → undefined", () => {
    expect(decodeTeamsSyncCursor("nimbus-other:eyJ2IjoxfQ")).toBeUndefined();
  });

  test("bad base64 after correct prefix → undefined", () => {
    expect(decodeTeamsSyncCursor(`${TEAMS_CURSOR_PREFIX}!!!not-base64`)).toBeUndefined();
  });
});

// ─── L143: decodeTeamsSyncCursor returns undefined on malformed ───────────────

describe("decodeTeamsSyncCursor — undefined on malformed", () => {
  test("partially valid object (missing deltaByKey) → undefined", () => {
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
          // deltaByKey omitted
        }),
      ),
    ).toBeUndefined();
  });

  test("numeric literal payload → undefined", () => {
    expect(decodeTeamsSyncCursor(encodeRaw(42))).toBeUndefined();
  });
});
