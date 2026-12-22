import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { dbRun } from "../db/write.ts";
import { noteGuardMetaWrite } from "../guard/guard-meta-generation.ts";
import { GUARD_STAGED_MAX_LINES } from "./guard-commit-rpc.ts";
import {
  builtIndex,
  CUSTOMER_EMAIL,
  callCommit,
  commitDeps,
  commitFailure,
  TICKET_PASSAGE,
} from "./testing/guard-commit.test-helpers.ts";

let db: Database;
beforeEach(async () => {
  db = await builtIndex();
});
afterEach(() => db.close());

const check = (added: unknown, d = commitDeps(db, "declined")): Promise<unknown> =>
  callCommit("guard.checkStaged", { added }, d);

describe("guard.checkStaged", () => {
  test("an added line with the customer's email is one email match, by file and line, never the value", async () => {
    const out = await check([
      { file: "src/a.ts", line: 3, text: "const x = 1;" },
      { file: "src/fixtures.ts", line: 12, text: `const owner = "${CUSTOMER_EMAIL}";` },
    ]);
    expect(out).toEqual({
      allowed: false,
      matches: [
        {
          file: "src/fixtures.ts",
          line: 12,
          kind: "email",
          service: "zendesk",
          itemId: "zendesk:1",
        },
      ],
    });
    const wire = JSON.stringify(out);
    expect(wire).not.toContain(CUSTOMER_EMAIL);
    expect(wire.toLowerCase()).not.toContain("jane");
  });

  test("clean lines are allowed with no matches", async () => {
    expect(
      await check([
        { file: "README.md", line: 1, text: "Nothing to see in this line at all, really." },
      ]),
    ).toEqual({ allowed: true, matches: [] });
    expect(await check([])).toEqual({ allowed: true, matches: [] });
  });

  test("a pasted 11-word passage of a ticket is a text match; the response holds none of its words", async () => {
    const pasted = TICKET_PASSAGE.split(" ").slice(1, 12).join(" ");
    expect(pasted.split(" ")).toHaveLength(11);
    const out = (await check([{ file: "docs/notes.md", line: 40, text: `> ${pasted}` }])) as {
      allowed: boolean;
      matches: unknown[];
    };
    expect(out.allowed).toBe(false);
    expect(out.matches).toEqual([
      { file: "docs/notes.md", line: 40, kind: "text", service: "zendesk", itemId: "zendesk:1" },
    ]);
    const wire = JSON.stringify(out);
    for (const word of ["refund", "parcel", "vanished", "Leeds"]) expect(wire).not.toContain(word);
  });

  test("a passage wrapped over consecutive added lines still matches, on the line where it starts", async () => {
    const words = TICKET_PASSAGE.split(" ");
    const out = (await check([
      { file: "notes.md", line: 7, text: words.slice(0, 5).join(" ") },
      { file: "notes.md", line: 8, text: words.slice(5, 11).join(" ") },
    ])) as { matches: { line: number; kind: string }[] };
    expect(out.matches.filter((m) => m.kind === "text").map((m) => m.line)).toEqual([7]);
  });

  test("the same words split over two files, or over non-consecutive lines, are not joined", async () => {
    const words = TICKET_PASSAGE.split(" ");
    for (const added of [
      [
        { file: "a.md", line: 1, text: words.slice(0, 5).join(" ") },
        { file: "b.md", line: 2, text: words.slice(5, 11).join(" ") },
      ],
      [
        { file: "a.md", line: 1, text: words.slice(0, 5).join(" ") },
        { file: "a.md", line: 3, text: words.slice(5, 11).join(" ") },
      ],
    ]) {
      expect(await check(added)).toEqual({ allowed: true, matches: [] });
    }
  });

  test("a text run that is a common phrase (guard_common) is ignored", async () => {
    const run = TICKET_PASSAGE;
    const hits = (await check([{ file: "x.md", line: 1, text: run }])) as { allowed: boolean };
    expect(hits.allowed).toBe(false);
    // Every stored text hash of the ticket made common: the run no longer matches.
    dbRun(db, "INSERT INTO guard_common (hash) SELECT hash FROM guard_fp WHERE kind = 'text'", []);
    expect(await check([{ file: "x.md", line: 1, text: run }])).toEqual({
      allowed: true,
      matches: [],
    });
  });

  test("checkStaged never touches an allowance", async () => {
    dbRun(db, "INSERT INTO guard_allow (repo_key, expires_at) VALUES ('k', ?)", [
      Number.MAX_SAFE_INTEGER,
    ]);
    await check([{ file: "f", line: 1, text: CUSTOMER_EMAIL }]);
    expect(db.query("SELECT COUNT(*) AS n FROM guard_allow").get()).toEqual({ n: 1 });
  });
});

describe("out of date: blocked, naming nothing", () => {
  test("fingerprints marked stale block every check with blocked: rebuilding and no matches", async () => {
    dbRun(db, "INSERT OR REPLACE INTO guard_meta (key, value) VALUES ('stale', '1')", []);
    noteGuardMetaWrite();
    const d = commitDeps(db, "declined");
    for (const text of [CUSTOMER_EMAIL, "clean line"]) {
      expect(
        await callCommit("guard.checkStaged", { added: [{ file: "f", line: 1, text }] }, d),
      ).toEqual({
        allowed: false,
        matches: [],
        blocked: "rebuilding",
      });
    }
  });

  test("no guard context (never set up) blocks too", async () => {
    const d = commitDeps(db, "declined", [], { context: () => undefined });
    expect(await check([{ file: "f", line: 1, text: "clean" }], d)).toEqual({
      allowed: false,
      matches: [],
      blocked: "rebuilding",
    });
  });
});

describe("params", () => {
  test("bad params are -32602", async () => {
    for (const params of [
      undefined,
      {},
      [],
      { added: "x" },
      { added: [{ file: "", line: 1, text: "" }] },
      { added: [{ file: "f", line: 0, text: "" }] },
      { added: [{ file: "f", line: 1.5, text: "" }] },
      { added: [{ file: "f", line: 1, text: 7 }] },
      { added: [{ file: "f", line: 1, text: "", extra: 1 }] },
      { added: [null] },
      { added: [], repoGitDir: "/x/.git" },
    ]) {
      const e = await commitFailure(
        callCommit("guard.checkStaged", params, commitDeps(db, "declined")),
      );
      expect(e.rpcCode).toBe(-32602);
    }
  });

  test("more than GUARD_STAGED_MAX_LINES lines in one call is -32602; that many is fine", async () => {
    const lines = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ file: "f", line: i + 1, text: "x" }));
    expect(GUARD_STAGED_MAX_LINES).toBe(5000);
    expect(await check(lines(GUARD_STAGED_MAX_LINES))).toEqual({ allowed: true, matches: [] });
    const e = await commitFailure(check(lines(GUARD_STAGED_MAX_LINES + 1)));
    expect(e.rpcCode).toBe(-32602);
  });
});
