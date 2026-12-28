import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { dbRun } from "../db/write.ts";
import { noteGuardMetaWrite } from "../guard/guard-meta-generation.ts";
import { plantForTest, unplantForTest } from "../honeytoken/testing/planted.test-helpers.ts";
import {
  GUARD_STAGED_MAX_BYTES,
  GUARD_STAGED_MAX_LINES,
  GUARD_STAGED_MAX_MATCHES,
  guardRepoKey,
  normalizeRepoGitDir,
} from "./guard-commit-rpc.ts";
import { GUARD_CHECK_TTL_MS, GUARD_MAX_PENDING_PER_REPO } from "./guard-commit-state.ts";
import {
  builtIndex,
  CUSTOMER_EMAIL,
  callCommit,
  commitDeps,
  commitFailure,
  commitState,
  NOW,
  REPO,
  TICKET_PASSAGE,
} from "./testing/guard-commit.test-helpers.ts";

let db: Database;
beforeEach(async () => {
  db = await builtIndex();
});
afterEach(() => db.close());

/** One chunk that starts a commit's check; the minted `checkId` is checked, then left out of the result. */
async function check(added: unknown, d = commitDeps(db, "declined")): Promise<unknown> {
  const out = (await callCommit("guard.checkStaged", { repoGitDir: REPO, added }, d)) as {
    checkId: unknown;
  };
  expect(out.checkId).toMatch(/^[0-9a-f-]{36}$/);
  const { checkId: _id, ...rest } = out;
  return rest;
}

const clean = { allowed: true, matches: [], total: 0, truncated: false };

describe("a planted decoy (I69)", () => {
  afterEach(() => unplantForTest());

  test("names its lines, not its value, and no allowance lets the commit through", async () => {
    const decoy = plantForTest();
    const d = commitDeps(db, "approved");
    const send = (added: unknown, checkId?: string) =>
      callCommit("guard.checkStaged", { repoGitDir: REPO, added, checkId }, d) as Promise<{
        checkId: string;
      }>;
    const first = await send([
      { file: "a.env", line: 1, text: "PORT=1" },
      { file: "a.env", line: 2, text: `KEY=${decoy.github}` },
    ]);
    expect(first).toMatchObject({
      allowed: false,
      blocked: "honeytoken",
      honeytokens: [{ file: "a.env", line: 2 }],
    });
    expect(JSON.stringify(first)).not.toContain(decoy.github);
    // A later clean chunk of the same commit does not clear it.
    await send([{ file: "b.ts", line: 1, text: "const x = 1;" }], first.checkId);
    expect(
      await callCommit("guard.consumeAllow", { repoGitDir: REPO, checkId: first.checkId }, d),
    ).toEqual({ allowed: false, blocked: "honeytoken" });
    await expect(callCommit("guard.allowCommit", { repoGitDir: REPO }, d)).rejects.toThrow();
    expect(decoy.sightings()).toMatchObject([{ place: "commit" }]);
  });
});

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
      total: 1,
      truncated: false,
    });
    const wire = JSON.stringify(out);
    expect(wire).not.toContain(CUSTOMER_EMAIL);
    expect(wire.toLowerCase()).not.toContain("jane");
  });

  test("inside a run of consecutive lines 10–12, an email on line 12 is reported on line 12", async () => {
    const out = (await check([
      { file: "f.ts", line: 10, text: "const a = 1;" },
      { file: "f.ts", line: 11, text: "const b = 2;" },
      { file: "f.ts", line: 12, text: `const c = "${CUSTOMER_EMAIL}";` },
    ])) as { matches: { line: number; kind: string }[] };
    expect(out.matches.map((m) => [m.kind, m.line])).toEqual([["email", 12]]);
  });

  test("clean lines are allowed with no matches", async () => {
    expect(
      await check([
        { file: "README.md", line: 1, text: "Nothing to see in this line at all, really." },
      ]),
    ).toEqual(clean);
    expect(await check([])).toEqual(clean);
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

  test("a passage wrapped over consecutive lines matches on the line where it starts, not the block's first", async () => {
    const words = TICKET_PASSAGE.split(" ");
    const out = (await check([
      { file: "notes.md", line: 6, text: "intro line" },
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
      expect(await check(added)).toEqual(clean);
    }
  });

  test("a text run that is a common phrase (guard_common) is ignored", async () => {
    const hits = (await check([{ file: "x.md", line: 1, text: TICKET_PASSAGE }])) as {
      allowed: boolean;
    };
    expect(hits.allowed).toBe(false);
    dbRun(db, "INSERT INTO guard_common (hash) SELECT hash FROM guard_fp WHERE kind = 'text'", []);
    expect(await check([{ file: "x.md", line: 1, text: TICKET_PASSAGE }])).toEqual(clean);
  });

  test("checkStaged never touches the allowance row", async () => {
    dbRun(db, "INSERT INTO guard_allow (repo_key, expires_at) VALUES (?, ?)", [
      guardRepoKey(REPO),
      Number.MAX_SAFE_INTEGER,
    ]);
    await check([{ file: "f", line: 1, text: CUSTOMER_EMAIL }]);
    expect(db.query("SELECT COUNT(*) AS n FROM guard_allow").get()).toEqual({ n: 1 });
  });
});

describe("ruling R2: at most 200 matches a reply, with the total", () => {
  test("201 matching lines list 200, total 201, truncated", async () => {
    const added = Array.from({ length: GUARD_STAGED_MAX_MATCHES + 1 }, (_, i) => ({
      file: "big.ts",
      line: 2 * i + 1, // not consecutive: one block per line
      text: CUSTOMER_EMAIL,
    }));
    const out = (await check(added)) as { matches: unknown[]; total: number; truncated: boolean };
    expect(GUARD_STAGED_MAX_MATCHES).toBe(200);
    expect(out.matches).toHaveLength(200);
    expect(out.total).toBe(201);
    expect(out.truncated).toBe(true);
  });

  test("a resent tail is counted once per check: the totals of a check's replies add up exactly", async () => {
    const d = commitDeps(db, "declined");
    const at = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => ({
        file: "big.ts",
        line: 2 * (from + i) + 1,
        text: CUSTOMER_EMAIL,
      }));
    const first = (await callCommit(
      "guard.checkStaged",
      { repoGitDir: REPO, added: at(0, 210) },
      d,
    )) as { checkId: string; total: number };
    expect(first.total).toBe(210);
    // The next chunk resends the last 8 lines (some never listed in the truncated first reply) and adds 5.
    const added = at(202, 13);
    const next = (await callCommit(
      "guard.checkStaged",
      { repoGitDir: REPO, added, checkId: first.checkId },
      d,
    )) as { matches: { line: number }[]; total: number; truncated: boolean };
    expect(next.total).toBe(5);
    expect(next.matches.map((m) => m.line)).toEqual([421, 423, 425, 427, 429]);
    expect(next.truncated).toBe(false);
    expect(first.total + next.total).toBe(215);
  });
});

describe("ruling R4: one check, one gateway-minted id", () => {
  const line = [{ file: "f", line: 1, text: "x" }];
  const chunk = (checkId: string | undefined, d = commitDeps(db, "declined")) =>
    callCommit("guard.checkStaged", { repoGitDir: REPO, added: line, checkId }, d);

  test("every first call mints a different random id", async () => {
    const a = (await chunk(undefined)) as { checkId: string };
    const b = (await chunk(undefined)) as { checkId: string };
    expect(a.checkId).not.toBe(b.checkId);
    expect(await chunk(a.checkId)).toMatchObject({ checkId: a.checkId, allowed: true });
  });

  test("an unknown checkId (a gateway restart, a made-up id) is refused: ERR_GUARD_UNKNOWN_CHECK", async () => {
    for (const id of ["00000000-0000-4000-8000-000000000000", "made-up"]) {
      const e = await commitFailure(chunk(id));
      expect(e.rpcCode).toBe(-32000);
      expect(e.message).toStartWith("ERR_GUARD_UNKNOWN_CHECK");
    }
  });

  test("another repository's checkId is refused", async () => {
    const a = (await chunk(undefined)) as { checkId: string };
    const other = REPO.replace("shop", "other");
    const e = await commitFailure(
      callCommit(
        "guard.checkStaged",
        { repoGitDir: other, added: line, checkId: a.checkId },
        commitDeps(db, "declined"),
      ),
    );
    expect(e.message).toStartWith("ERR_GUARD_UNKNOWN_CHECK");
  });

  test("a check is forgotten 15 minutes after it started: a later chunk is refused", async () => {
    expect(GUARD_CHECK_TTL_MS).toBe(900_000);
    const a = (await chunk(undefined)) as { checkId: string };
    const later = (ms: number) => commitDeps(db, "declined", [], { now: () => NOW + ms });
    expect(await chunk(a.checkId, later(GUARD_CHECK_TTL_MS - 1))).toMatchObject({ allowed: true });
    const e = await commitFailure(chunk(a.checkId, later(GUARD_CHECK_TTL_MS)));
    expect(e.message).toStartWith("ERR_GUARD_UNKNOWN_CHECK");
  });

  test("ruling R7: a 17th check of one repo forgets the oldest, whose id then fails closed", async () => {
    expect(GUARD_MAX_PENDING_PER_REPO).toBe(16);
    const ids: string[] = [];
    for (let i = 0; i < 17; i++)
      ids.push(((await chunk(undefined)) as { checkId: string }).checkId);
    expect(commitState.pending.size).toBe(16);
    const e = await commitFailure(chunk(ids[0]));
    expect(e.message).toStartWith("ERR_GUARD_UNKNOWN_CHECK");
    expect(await chunk(ids[1])).toMatchObject({ allowed: true });
    // Another repository's checks are not counted against this one.
    const other = REPO.replace("shop", "other");
    const d = commitDeps(db, "declined");
    await callCommit("guard.checkStaged", { repoGitDir: other, added: line }, d);
    expect(await chunk(ids[1])).toMatchObject({ allowed: true });
  });

  test("ruling R7: every commit RPC sweeps expired checks, guard.show included", async () => {
    await chunk(undefined);
    expect(commitState.pending.size).toBe(1);
    const later = commitDeps(db, "declined", [], { now: () => NOW + GUARD_CHECK_TTL_MS });
    await callCommit("guard.show", { itemId: "zendesk:1" }, later);
    expect(commitState.pending.size).toBe(0);
  });

  test("starting a check forgets the expired ones", async () => {
    await chunk(undefined);
    expect(commitState.pending.size).toBe(1);
    await chunk(undefined, commitDeps(db, "declined", [], { now: () => NOW + GUARD_CHECK_TTL_MS }));
    expect(commitState.pending.size).toBe(1);
  });
});

describe("out of date: blocked, naming nothing", () => {
  const blocked = {
    allowed: false,
    matches: [],
    total: 0,
    truncated: false,
    blocked: "rebuilding",
  };

  test("fingerprints marked stale block every check with blocked: rebuilding and no matches", async () => {
    dbRun(db, "INSERT OR REPLACE INTO guard_meta (key, value) VALUES ('stale', '1')", []);
    noteGuardMetaWrite();
    for (const text of [CUSTOMER_EMAIL, "clean line"]) {
      expect(await check([{ file: "f", line: 1, text }])).toEqual(blocked);
    }
  });

  test("no guard context (never set up) blocks too", async () => {
    const d = commitDeps(db, "declined", [], { context: () => undefined });
    expect(await check([{ file: "f", line: 1, text: "clean" }], d)).toEqual(blocked);
  });
});

describe("params", () => {
  test("bad params are -32602", async () => {
    const one = [{ file: "f", line: 1, text: "" }];
    for (const params of [
      undefined,
      {},
      [],
      { repoGitDir: REPO, added: "x" },
      { added: one },
      { repoGitDir: "relative/.git", added: one },
      { repoGitDir: REPO, added: one, checkId: 7 },
      { repoGitDir: REPO, added: one, checkId: "" },
      { repoGitDir: REPO, added: one, first: true },
      { repoGitDir: REPO, added: [{ file: "", line: 1, text: "" }] },
      { repoGitDir: REPO, added: [{ file: "f", line: 0, text: "" }] },
      { repoGitDir: REPO, added: [{ file: "f", line: 1.5, text: "" }] },
      { repoGitDir: REPO, added: [{ file: "f", line: 1, text: 7 }] },
      { repoGitDir: REPO, added: [{ file: "f", line: 1, text: "", extra: 1 }] },
      { repoGitDir: REPO, added: [null] },
      { repoGitDir: REPO, added: [], matchCount: 1 },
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
    expect(await check(lines(GUARD_STAGED_MAX_LINES))).toEqual(clean);
    const e = await commitFailure(check(lines(GUARD_STAGED_MAX_LINES + 1)));
    expect(e.rpcCode).toBe(-32602);
  });

  test("more than 256 KiB of text in one call is -32602 naming the cap; exactly 256 KiB is fine", async () => {
    expect(GUARD_STAGED_MAX_BYTES).toBe(262_144);
    const at = [{ file: "f", line: 1, text: "a".repeat(GUARD_STAGED_MAX_BYTES) }];
    expect(await check(at)).toEqual(clean);
    // Multi-byte text counts in UTF-8 bytes: one three-byte character past a third of the cap is over it.
    const over = [
      { file: "f", line: 1, text: "€".repeat(Math.ceil(GUARD_STAGED_MAX_BYTES / 3) + 1) },
    ];
    const e = await commitFailure(check(over));
    expect(e.rpcCode).toBe(-32602);
    expect(e.message).toContain("at most 262144 (256 KiB)");
  });
});

describe("ruling R3: the repository key of a normalised git dir", () => {
  test("Windows spellings of one directory give one key; a different directory another", () => {
    const k = guardRepoKey(String.raw`C:\Work\Shop\.git`, "win32");
    expect(guardRepoKey("c:/work/shop/.git", "win32")).toBe(k);
    expect(guardRepoKey("C:/Work/Shop/sub/../.git", "win32")).toBe(k);
    expect(guardRepoKey("C:/Work/Other/.git", "win32")).not.toBe(k);
    expect(normalizeRepoGitDir("C:/Work/Shop/.git", "win32")).toBe(String.raw`c:\work\shop\.git`);
  });

  test("POSIX paths resolve `..` and `.` but keep their case", () => {
    const k = guardRepoKey("/work/shop/.git", "linux");
    expect(guardRepoKey("/work/shop/./x/../.git", "linux")).toBe(k);
    expect(guardRepoKey("/Work/Shop/.git", "linux")).not.toBe(k);
  });
});
