import { describe, expect, test } from "bun:test";
import { encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";
import {
  type AlertMemory,
  carryRepos,
  decodeAlertMemory,
  dueLists,
  encodeAlertMemory,
  type ListMemory,
  NOT_READ_YET,
  type RepoMemory,
  watchedRepos,
} from "./read-state.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-12-30T08:00:00Z");
const READ: ListMemory = {
  state: "read",
  completeMs: NOW - 2 * HOUR,
  attemptMs: NOW - 2 * HOUR,
  wholeMs: NOW - 5 * HOUR,
};
const CUT: ListMemory = { ...READ, state: "cut", wholeMs: null };
const REFUSED: ListMemory = {
  state: "not_allowed",
  completeMs: null,
  attemptMs: NOW - HOUR,
  wholeMs: null,
};

const repo = (name: string, over: Partial<RepoMemory> = {}): RepoMemory => ({
  name,
  lists: { dependabot: READ, code: CUT, secret: REFUSED },
  unwatchedSince: null,
  ...over,
});
const memory = (...repos: RepoMemory[]): AlertMemory => ({ repos, dropped: 0 });
const watched = (...repos: string[]) => ({ repos, dropped: 0 });

describe("the cursor", () => {
  test("goes there and back", () => {
    const m: AlertMemory = {
      repos: [repo("Acme/API"), repo("acme/web", { unwatchedSince: NOW - HOUR })],
      dropped: 3,
    };
    expect(decodeAlertMemory(encodeAlertMemory(m), NOW)).toEqual(m);
  });

  test("none, a foreign and a damaged one are none", () => {
    for (const raw of [null, "", "nimbus-ghub1:e30", "nimbus-ghsec1:%%%", "nimbus-ghsec1:W10"]) {
      expect(decodeAlertMemory(raw, NOW)).toBeNull();
    }
    expect(
      decodeAlertMemory(encodeNimbusJsonCursor("nimbus-ghsec1:", { repos: 7 }), NOW),
    ).toBeNull();
  });

  test("a damaged entry costs only itself", () => {
    const good = [["read", NOW - HOUR, NOW - HOUR, NOW - HOUR], ["read"], "x"];
    const raw = encodeNimbusJsonCursor("nimbus-ghsec1:", {
      repos: [["a/b", good, null], 7, ["", good, null], ["c/d", [], "soon"]],
      dropped: -1,
    });
    expect(decodeAlertMemory(raw, NOW)).toEqual({
      repos: [
        {
          name: "a/b",
          lists: {
            dependabot: {
              state: "read",
              completeMs: NOW - HOUR,
              attemptMs: NOW - HOUR,
              wholeMs: NOW - HOUR,
            },
            code: NOT_READ_YET,
            secret: NOT_READ_YET,
          },
          unwatchedSince: null,
        },
        {
          name: "c/d",
          lists: { dependabot: NOT_READ_YET, code: NOT_READ_YET, secret: NOT_READ_YET },
          unwatchedSince: null,
        },
      ],
      dropped: 0,
    });
  });

  test.each<[string, unknown[]]>([
    ["an unknown state", ["fine", NOW, NOW, NOW]],
    ["read, but never", ["read", null, NOW, null]],
    ["cut, but never", ["cut", null, NOW, null]],
    ["completed in the future", ["read", NOW + HOUR, NOW, NOW]],
    ["tried in the future", ["failed", null, NOW + HOUR, null]],
    ["a time that is none", ["failed", null, "now", null]],
  ])("%s reads as not read yet", (_name, list) => {
    const raw = encodeNimbusJsonCursor("nimbus-ghsec1:", {
      repos: [["a/b", [list, list, list], null]],
      dropped: 0,
    });
    expect(decodeAlertMemory(raw, NOW)?.repos[0]?.lists.dependabot).toEqual(NOT_READ_YET);
  });
});

describe("carryRepos", () => {
  test("every watched repository is known from the first run on", () => {
    expect(carryRepos(null, { repos: ["a/b", "c/d"], dropped: 4 }, NOW)).toEqual({
      memory: {
        repos: ["a/b", "c/d"].map((name) => ({
          name,
          lists: { dependabot: NOT_READ_YET, code: NOT_READ_YET, secret: NOT_READ_YET },
          unwatchedSince: null,
        })),
        dropped: 4,
      },
      forget: [],
    });
  });

  test("another spelling is the same repository", () => {
    const { memory: m } = carryRepos(memory(repo("acme/api")), watched("Acme/API"), NOW);
    expect(m).toEqual(memory(repo("Acme/API")));
  });

  test("one that is no longer watched waits for a day", () => {
    const first = carryRepos(memory(repo("a/b")), watched(), NOW);
    expect(first).toEqual({ memory: memory(repo("a/b", { unwatchedSince: NOW })), forget: [] });

    const later = carryRepos(first.memory, watched(), NOW + 23 * HOUR);
    expect(later).toEqual(first);

    expect(carryRepos(first.memory, watched("a/b"), NOW + 23 * HOUR).memory).toEqual(
      memory(repo("a/b")),
    );
    expect(carryRepos(first.memory, watched(), NOW + 25 * HOUR)).toEqual({
      memory: memory(),
      forget: ["a/b"],
    });
  });
});

describe("dueLists", () => {
  const at = (attemptMs: number | null): ListMemory => ({ ...REFUSED, attemptMs });
  const lists = (d: number | null, c: number | null, s: number | null) => ({
    lists: { dependabot: at(d), code: at(c), secret: at(s) },
  });

  test("never tried first, then the oldest attempt, an hour after it", () => {
    const m = memory(
      repo("a/b", lists(NOW - HOUR, NOW - HOUR + 1, NOW - 3 * HOUR)),
      repo("c/d", lists(null, NOW - 2 * HOUR, null)),
    );
    expect(dueLists(m, NOW).map((d) => `${d.repo} ${d.list}`)).toEqual([
      "c/d dependabot",
      "c/d secret",
      "a/b secret",
      "c/d code",
      "a/b dependabot",
    ]);
  });

  test("a repository in its last day is not asked for", () => {
    const gone = repo("a/b", { unwatchedSince: NOW, ...lists(null, null, null) });
    expect(dueLists(memory(gone), NOW)).toEqual([]);
    expect(watchedRepos(memory(gone, repo("c/d"))).map((r) => r.name)).toEqual(["c/d"]);
  });
});
