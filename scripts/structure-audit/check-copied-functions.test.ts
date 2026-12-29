import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  type CopyList,
  copiesIn,
  currentCopies,
  isRead,
  judge,
  messages,
  parseList,
  shortened,
} from "./check-copied-functions.ts";
import type { FoundFunction } from "./copied-functions/shapes.ts";
import { auditOutputPath } from "./lib.ts";

const G = "packages/gateway/src";

function found(member: string, shape = "same", exported = false): FoundFunction {
  const [file = "", name = ""] = member.split("#");
  return { file, name, line: 1, exported, shape };
}

const list = (groups: string[][], allowed: CopyList["allowed"] = []): CopyList => ({
  groups,
  allowed,
});

const [A, B, C, D] = [`${G}/a.ts#day`, `${G}/b.ts#isoDay`, `${G}/c.ts#day`, `${G}/d.ts#day`];

const members = (groups: readonly FoundFunction[][]): string[][] =>
  groups.map((g) => g.map((f) => `${f.file}#${f.name}`));

describe("isRead", () => {
  test.each([
    [`${G}/x.ts`, true],
    ["packages/ui/src/x.tsx", true],
    ["packages/github-actions/shared/src/x.ts", false],
    [`${G}/x.test.ts`, false],
    [`${G}/x.d.ts`, false],
    [`${G}/x.test-helpers.ts`, false],
    [`${G}/ipc/testing/x.ts`, false],
    [`${G}/_lib/__fixtures__/x.ts`, false],
    [`${G}/perf/fixtures/x.ts`, false],
    ["packages/gateway/test/x.ts", false],
    ["scripts/x.ts", false],
    // The deliberate twin of gateway-process.ts: a test holds the two equal.
    ["packages/cli/src/lib/gw-state-helpers.ts", false],
  ])("%s: %p", (path, expected) => {
    expect(isRead(path)).toBe(expected);
  });
});

describe("copiesIn", () => {
  test("equal shapes in two files are one group, in the order of their names", () => {
    expect(members(copiesIn([found(B), found(A), found(C, "other")]))).toEqual([[A, B]]);
  });

  test("the same file twice is no copy", () => {
    expect(copiesIn([found(A), found(`${G}/a.ts#other`)])).toEqual([]);
  });

  test("two packages are not compared", () => {
    expect(copiesIn([found(A), found("packages/cli/src/a.ts#day")])).toEqual([]);
  });
});

describe("judge", () => {
  const two = copiesIn([found(A), found(B)]);

  test("a copy that nobody listed is refused", () => {
    expect(members(judge(two, list([])).fresh)).toEqual([[A, B]]);
  });

  test("a listed one passes, on either list", () => {
    expect(judge(two, list([[A, B]]))).toEqual({ fresh: [], stale: [] });
    const allowed = list([], [{ members: [A, B], why: "one each, by rule" }]);
    expect(judge(two, allowed)).toEqual({ fresh: [], stale: [] });
  });

  test("one more copy of a listed function is refused", () => {
    const three = copiesIn([found(A), found(B), found(C)]);
    const { fresh, stale } = judge(three, list([[A, B]]));
    expect(members(fresh)).toEqual([[A, B, C]]);
    expect(stale).toEqual([]);
  });

  test("a repair in all listed copies, or in half of them, passes", () => {
    const listed = list([[A, B, C, D]]);
    const repaired = [found(A, "v2"), found(B, "v2"), found(C, "v2"), found(D, "v2")];
    expect(judge(copiesIn(repaired), listed)).toEqual({ fresh: [], stale: [] });
    const half = [found(A, "v2"), found(B, "v2"), found(C), found(D)];
    expect(judge(copiesIn(half), listed)).toEqual({ fresh: [], stale: [] });
  });

  test("a member that is gone is stale, and so is a whole entry", () => {
    const moved = copiesIn([found(A), found(D)]);
    expect(judge(moved, list([[A, B]])).stale).toEqual([[A, B]]);
    expect(judge(two, list([[A, B, C]])).stale).toEqual([[C]]);
    expect(judge([], list([], [{ members: [A, B], why: "x" }])).stale).toEqual([[A, B]]);
  });
});

describe("messages", () => {
  const say = (now: FoundFunction[], listed: CopyList): string[] =>
    messages(judge(copiesIn(now), listed), listed);

  test("a new copy is named with its place and with the one to import", () => {
    const [line, ...more] = say([found(A), found(B, "same", true), found(C)], list([[A, B]]));
    expect(more).toEqual([]);
    expect(line).toStartWith(`::error file=${G}/c.ts,line=1::day is the same function as isoDay`);
    expect(line).toContain("Import it");
  });

  test("two copies that nobody listed are both named", () => {
    expect(say([found(A), found(B)], list([])).map((l) => l.split(",line")[0])).toEqual([
      `::error file=${G}/b.ts`,
      `::error file=${G}/a.ts`,
    ]);
  });

  test("two listed entries that became one function are named too", () => {
    const all = [found(A), found(B), found(C), found(D)];
    expect(
      say(
        all,
        list([
          [A, B],
          [C, D],
        ]),
      ).length,
    ).toBeGreaterThan(0);
  });

  test("nothing to say when all is listed", () => {
    expect(say([found(A), found(B)], list([[A, B]]))).toEqual([]);
  });
});

describe("shortened", () => {
  test("takes away what is gone and adds nothing", () => {
    const now = copiesIn([found(A), found(B), found(D, "new"), found(`${G}/e.ts#x`, "new")]);
    const before = list(
      [
        [A, B, C],
        [`${G}/x.ts#f`, `${G}/y.ts#f`],
      ],
      [{ members: [`${G}/x.ts#g`, `${G}/y.ts#g`], why: "x" }],
    );
    expect(shortened(now, before)).toEqual(list([[A, B]]));
  });
});

test("--update keeps a listed group that got one more copy", () => {
  const three = copiesIn([found(A), found(B), found(C)]);
  expect(shortened(three, list([[A, B]]))).toEqual(list([[A, B]]));
});

describe("parseList", () => {
  test("reads both parts", () => {
    const value = { groups: [[A, B]], allowed: [{ members: [A, C], why: "by rule" }] };
    expect(parseList(value)).toEqual(value);
  });

  test.each([
    ["no object", []],
    ["no groups", { allowed: [] }],
    ["a group of one", { groups: [[A]], allowed: [] }],
    ["a member that names no function", { groups: [[A, `${G}/b.ts`]], allowed: [] }],
    ["an allowed entry without a reason", { groups: [], allowed: [{ members: [A, B], why: " " }] }],
  ])("refuses %s", (_name, value) => {
    expect(() => parseList(value)).toThrow("copied-functions-baseline.json");
  });
});

test("the list matches the code", () => {
  const path = auditOutputPath("copied-functions-baseline.json");
  const committed = parseList(JSON.parse(readFileSync(path, "utf8")));
  const copies = currentCopies();
  expect(copies.length).toBeGreaterThan(0);
  const { fresh, stale } = judge(copies, committed);
  expect(members(fresh)).toEqual([]);
  expect(stale).toEqual([]);
}, 60_000); // reads the whole repository, which takes over 5 s on a CI machine
