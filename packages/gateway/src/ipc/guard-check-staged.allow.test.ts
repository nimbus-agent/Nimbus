import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { dbRun } from "../db/write.ts";
import { setGuardContext } from "../guard/guard-context.ts";
import { noteGuardMetaWrite } from "../guard/guard-meta-generation.ts";
import { rebuildGuardFingerprints } from "../guard/guard-rebuild.ts";
import {
  GUARD_ALLOW_MAX_RECORDS,
  GUARD_ALLOW_MS,
  guardRepoKey,
  normalizeRepoGitDir,
  recordCountText,
} from "./guard-commit-rpc.ts";
import {
  allowRows,
  BOB,
  builtIndexWithTwoCustomers,
  CLEAN,
  COMMIT_CTX,
  callCommit,
  commitDeps,
  commitFailure,
  JANE,
  NOW,
  REPO,
  TICKET_PASSAGE,
} from "./testing/guard-commit.test-helpers.ts";

let db: Database;
beforeEach(async () => {
  db = await builtIndexWithTwoCustomers();
});
afterEach(() => {
  setGuardContext(undefined);
  db.close();
});

/** One chunk of a check: without `checkId` it starts one. Returns the check's id. */
async function chunk(added: unknown[], checkId?: string, repoGitDir = REPO, now = NOW) {
  const d = commitDeps(db, "declined", [], { now: () => now });
  const out = (await callCommit("guard.checkStaged", { repoGitDir, added, checkId }, d)) as {
    checkId: string;
  };
  return out.checkId;
}

async function end(checkId: string, repoGitDir = REPO, now = NOW): Promise<boolean> {
  const d = commitDeps(db, "declined", [], { now: () => now });
  const out = (await callCommit("guard.consumeAllow", { repoGitDir, checkId }, d)) as {
    allowed: boolean;
  };
  return out.allowed;
}

/** Checks a commit's chunks the way the CLI does (the first call mints the check's id), then ends it. */
async function commit(chunks: unknown[][], now = NOW): Promise<boolean> {
  let id: string | undefined;
  for (const added of chunks) id = await chunk(added, id, REPO, now);
  return end(id ?? "", REPO, now);
}

async function allow(now = NOW, asked: unknown[] = []): Promise<unknown> {
  return callCommit(
    "guard.allowCommit",
    { repoGitDir: REPO },
    commitDeps(db, "approved", asked, { now: () => now }),
  );
}

const usedRows = () =>
  db.query("SELECT action_json FROM audit_log WHERE action_type = 'guard.allow.used'").all() as {
    action_json: string;
  }[];

describe("ruling R1: the allowance is bound to the matches the owner approved", () => {
  test("blocked, approved, then the same commit passes once; the next is blocked again", async () => {
    expect(await commit([JANE])).toBe(false);
    const asked: unknown[] = [];
    expect(await allow(NOW, asked)).toEqual({
      approved: true,
      expiresAt: NOW + GUARD_ALLOW_MS,
      recordCount: 1,
    });
    // The count is the gateway's own record of the blocked commit.
    expect(asked).toEqual([
      {
        repository: normalizeRepoGitDir(REPO),
        allows: "1 record",
        records: ["zendesk:1 (zendesk)"],
      },
    ]);
    expect(allowRows(db)).toEqual([{ repo_key: guardRepoKey(REPO), expires_at: NOW + 600_000 }]);
    expect(await commit([JANE])).toBe(true);
    expect(await commit([JANE])).toBe(false);
    expect(usedRows().map((r) => JSON.parse(r.action_json))).toEqual([
      {
        repository: normalizeRepoGitDir(REPO),
        repoKey: guardRepoKey(REPO),
        matchCount: 1,
        recordCount: 1,
      },
    ]);
  });

  test("an approved set passes when the commit holds a subset of it, over several chunks", async () => {
    expect(await commit([JANE, CLEAN, BOB])).toBe(false);
    await allow();
    expect(await commit([CLEAN, JANE])).toBe(true);
    expect(allowRows(db)).toEqual([]);
  });

  test("a commit with a record the owner did not approve is blocked, and the allowance is kept", async () => {
    expect(await commit([JANE])).toBe(false);
    await allow();
    expect(await commit([JANE, BOB])).toBe(false);
    expect(allowRows(db)).toHaveLength(1);
    expect(usedRows()).toEqual([]);
    // The approved commit still goes through afterwards.
    expect(await commit([JANE])).toBe(true);
  });

  test("a different passage of an approved record is still the same record: (kind, itemId) is what is approved", async () => {
    expect(await commit([JANE])).toBe(false);
    await allow();
    // A text match of the same item is a different kind: not covered by an email approval.
    expect(await commit([[{ file: "n.md", line: 1, text: TICKET_PASSAGE }]])).toBe(false);
    expect(allowRows(db)).toHaveLength(1);
  });

  test("a clean commit passes without spending the allowance, even when it ends the check", async () => {
    expect(await commit([JANE])).toBe(false);
    await allow();
    expect(await commit([CLEAN, CLEAN])).toBe(true);
    expect(allowRows(db)).toHaveLength(1);
    expect(usedRows()).toEqual([]);
    expect(await commit([JANE])).toBe(true);
  });

  test("allowCommit with no blocked commit is ERR_GUARD_NOTHING_TO_ALLOW, before anyone is asked", async () => {
    const asked: unknown[] = [];
    const e = await commitFailure(
      callCommit("guard.allowCommit", { repoGitDir: REPO }, commitDeps(db, "approved", asked)),
    );
    expect(e.message).toStartWith("ERR_GUARD_NOTHING_TO_ALLOW");
    expect(asked).toEqual([]);
  });

  test("consumeAllow with an unknown checkId (a gateway restart) fails closed: ERR_GUARD_UNKNOWN_CHECK", async () => {
    await commit([JANE]);
    await allow();
    const e = await commitFailure(
      callCommit(
        "guard.consumeAllow",
        { repoGitDir: REPO, checkId: "00000000-0000-4000-8000-000000000000" },
        commitDeps(db, "declined"),
      ),
    );
    expect(e.message).toStartWith("ERR_GUARD_UNKNOWN_CHECK");
    expect(allowRows(db)).toHaveLength(1);
  });

  test("consumeAllow of a check started 15 minutes ago fails closed, even with a matching allowance", async () => {
    await commit([JANE]);
    await allow();
    const id = await chunk(JANE);
    const e = await commitFailure(
      callCommit(
        "guard.consumeAllow",
        { repoGitDir: REPO, checkId: id },
        commitDeps(db, "declined", [], { now: () => NOW + 900_000 }),
      ),
    );
    expect(e.message).toStartWith("ERR_GUARD_UNKNOWN_CHECK");
    expect(allowRows(db)).toHaveLength(1);
  });

  test("a guard that goes out of date before the check ends blocks it, clean or allowed, and keeps the allowance", async () => {
    await commit([JANE]);
    await allow();
    const ids = [await chunk(CLEAN), await chunk(JANE)];
    dbRun(db, "INSERT OR REPLACE INTO guard_meta (key, value) VALUES ('stale', '1')", []);
    noteGuardMetaWrite();
    for (const checkId of ids) {
      expect(
        await callCommit(
          "guard.consumeAllow",
          { repoGitDir: REPO, checkId },
          commitDeps(db, "declined"),
        ),
      ).toEqual({ allowed: false, blocked: "rebuilding" });
    }
    expect(allowRows(db)).toHaveLength(1);
    expect(usedRows()).toHaveLength(0);
  });

  test("ruling R4: two overlapping checks of one repo cannot make each other pass", async () => {
    // A's first chunk matches; B starts and is clean; A's later chunk is clean; A must still be blocked.
    const a = await chunk(JANE);
    const b = await chunk(CLEAN);
    expect(await chunk(CLEAN, a)).toBe(a);
    expect(await end(b)).toBe(true);
    expect(await end(a)).toBe(false);
    // And the other way round: B's match never leaks into A, and A never ends B.
    const a2 = await chunk(CLEAN);
    const b2 = await chunk(BOB);
    expect(await end(a2)).toBe(true);
    expect(await end(b2)).toBe(false);
    const e = await commitFailure(end(a2));
    expect(e.message).toStartWith("ERR_GUARD_UNKNOWN_CHECK");
  });

  test("a check that ends blocked while the owner's prompt is open does not change what is bound", async () => {
    expect(await commit([JANE])).toBe(false);
    const asked: unknown[] = [];
    const out = await callCommit(
      "guard.allowCommit",
      { repoGitDir: REPO },
      commitDeps(db, "approved", asked, {
        approve: async (payload) => {
          asked.push(payload);
          // Meanwhile another commit, with a different record, ends blocked.
          expect(await commit([BOB])).toBe(false);
          return "approved";
        },
      }),
    );
    expect(out).toMatchObject({ approved: true, recordCount: 1 });
    expect(asked).toEqual([
      {
        repository: normalizeRepoGitDir(REPO),
        allows: "1 record",
        records: ["zendesk:1 (zendesk)"],
      },
    ]);
    expect(await commit([BOB])).toBe(false);
    expect(await commit([JANE])).toBe(true);
  });

  test("ruling R6: more than 200 records is refused with no prompt; exactly 200 is asked", async () => {
    expect(GUARD_ALLOW_MAX_RECORDS).toBe(200);
    for (let i = 0; i < 201; i++) {
      dbRun(
        db,
        "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES (?, 'zendesk', 'ticket', ?, 't', 'x', ?, 1, 1)",
        [
          `bulk:${String(i)}`,
          `bulk-${String(i)}`,
          JSON.stringify({ requester_email: `c${String(i)}@bulk-cust.com` }),
        ],
      );
    }
    await rebuildGuardFingerprints(db, COMMIT_CTX, { liveContext: () => COMMIT_CTX, fresh: true });
    const lines = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        file: "x",
        line: 2 * i + 1,
        text: `c${String(i)}@bulk-cust.com`,
      }));
    expect(await commit([lines(201)])).toBe(false);
    const asked: unknown[] = [];
    expect(await allow(NOW, asked)).toEqual({
      approved: false,
      reason: "too many records to review; split the commit",
    });
    expect(asked).toEqual([]);
    expect(allowRows(db)).toEqual([]);
    // Refused unasked, but audited: one `guard.allow` row that names the refusal.
    const refused = db
      .query("SELECT hitl_status, action_json FROM audit_log WHERE action_type = 'guard.allow'")
      .all() as { hitl_status: string; action_json: string }[];
    expect(refused).toHaveLength(1);
    expect(refused[0]?.hitl_status).toBe("rejected");
    expect(JSON.parse(refused[0]?.action_json ?? "{}")).toEqual({
      repository: normalizeRepoGitDir(REPO),
      refused: "too many records to review; split the commit",
      recordCount: 201,
    });
    expect(await commit([lines(200)])).toBe(false);
    expect(await allow(NOW, asked)).toMatchObject({ approved: true, recordCount: 200 });
    expect(asked).toHaveLength(1);
  });

  test("ruling R5: the prompt counts records, not matches: one record matched two ways is 1 record", async () => {
    const passage = [{ file: "n.md", line: 9, text: TICKET_PASSAGE }];
    expect(await commit([JANE, passage])).toBe(false);
    const asked: unknown[] = [];
    expect(await allow(NOW, asked)).toMatchObject({ approved: true, recordCount: 1 });
    expect(asked).toEqual([
      {
        repository: normalizeRepoGitDir(REPO),
        allows: "1 record",
        records: ["zendesk:1 (zendesk)"],
      },
    ]);
    // Both kinds were approved, so the same commit passes.
    expect(await commit([JANE, passage])).toBe(true);
  });

  test("allowCommit asks about the repo's LATEST check that ended blocked", async () => {
    expect(await commit([JANE])).toBe(false);
    expect(await commit([BOB])).toBe(false);
    expect(await commit([CLEAN])).toBe(true);
    const asked: unknown[] = [];
    await allow(NOW, asked);
    expect(asked).toEqual([
      {
        repository: normalizeRepoGitDir(REPO),
        allows: "1 record",
        records: ["zendesk:2 (zendesk)"],
      },
    ]);
    expect(await commit([BOB])).toBe(true);
  });
});

describe("expiry", () => {
  test("at exactly 600000 ms the allowance has ended; 1 ms before it still counts", async () => {
    await commit([JANE]);
    await allow(NOW);
    expect(await commit([JANE], NOW + GUARD_ALLOW_MS)).toBe(false);
    expect(allowRows(db)).toEqual([]);
    await commit([JANE]);
    await allow(NOW);
    expect(await commit([JANE], NOW + GUARD_ALLOW_MS - 1)).toBe(true);
  });

  test("an allowance that expired 1 ms ago does not count, is cleared, and nothing is audited", async () => {
    await commit([JANE]);
    await allow(NOW);
    expect(await commit([JANE], NOW + GUARD_ALLOW_MS + 1)).toBe(false);
    expect(allowRows(db)).toEqual([]);
    expect(usedRows()).toEqual([]);
  });
});

describe("guard.allowCommit and guard.consumeAllow", () => {
  test("an allowance is for one repository: another git dir is still blocked", async () => {
    await commit([JANE]);
    await allow();
    const other = REPO.replace("shop", "other");
    const d = commitDeps(db, "declined");
    const id = await chunk(JANE, undefined, other);
    expect(await callCommit("guard.consumeAllow", { repoGitDir: other, checkId: id }, d)).toEqual({
      allowed: false,
    });
    expect(allowRows(db)).toHaveLength(1);
  });

  test("an answer other than approved writes no row and says why", async () => {
    await commit([JANE]);
    for (const reason of ["declined", "no_answer", "not_a_person"] as const) {
      expect(
        await callCommit("guard.allowCommit", { repoGitDir: REPO }, commitDeps(db, reason)),
      ).toEqual({ approved: false, reason });
    }
    expect(allowRows(db)).toEqual([]);
  });

  test("bad params are -32602, before anyone is asked; a client's matchCount is refused", async () => {
    await commit([JANE]);
    const asked: unknown[] = [];
    for (const params of [
      undefined,
      {},
      { repoGitDir: "relative/.git" },
      { repoGitDir: "" },
      { repoGitDir: REPO, matchCount: 1 },
    ]) {
      const e = await commitFailure(
        callCommit("guard.allowCommit", params, commitDeps(db, "approved", asked)),
      );
      expect(e.rpcCode).toBe(-32602);
    }
    for (const params of [undefined, {}, { repoGitDir: 7 }, { repoGitDir: REPO, x: 1 }]) {
      const e = await commitFailure(
        callCommit("guard.consumeAllow", params, commitDeps(db, "approved")),
      );
      expect(e.rpcCode).toBe(-32602);
    }
    expect(asked).toEqual([]);
    expect(recordCountText(1)).toBe("1 record");
    expect(recordCountText(3)).toBe("3 records");
  });
});

describe("guard.show", () => {
  test("names the record's service, title and type; an unknown id is ERR_GUARD_UNKNOWN_ITEM", async () => {
    expect(
      await callCommit("guard.show", { itemId: "zendesk:1" }, commitDeps(db, "declined")),
    ).toEqual({ service: "zendesk", title: "Refund request", type: "ticket" });
    const e = await commitFailure(
      callCommit("guard.show", { itemId: "zendesk:9" }, commitDeps(db, "declined")),
    );
    expect(e.rpcCode).toBe(-32000);
    expect(e.message).toStartWith("ERR_GUARD_UNKNOWN_ITEM");
    for (const params of [undefined, {}, { itemId: "" }, { itemId: "zendesk:1", x: 1 }]) {
      const bad = await commitFailure(callCommit("guard.show", params, commitDeps(db, "declined")));
      expect(bad.rpcCode).toBe(-32602);
    }
  });

  test("served to the owner's read kinds (editor included); mcp and the rest are refused", async () => {
    for (const kind of ["cli", "ui", "editor"] as const) {
      expect(
        await callCommit("guard.show", { itemId: "zendesk:1" }, commitDeps(db, "declined"), kind),
      ).toMatchObject({ service: "zendesk" });
    }
    for (const kind of ["mcp", "unknown", "http", "chatops", "fleet", "push"] as const) {
      const e = await commitFailure(
        callCommit("guard.show", { itemId: "zendesk:1" }, commitDeps(db, "declined"), kind),
      );
      expect(e.message).toStartWith("ERR_GUARD_FORBIDDEN_CLIENT");
    }
  });
});

describe("who may call the write methods", () => {
  test("only the owner's write kinds: editor, mcp and the rest are refused before anything runs", async () => {
    await commit([JANE]);
    await allow();
    for (const kind of ["mcp", "editor", "unknown", "http", "chatops", "fleet", "push"] as const) {
      for (const [method, params] of [
        ["guard.checkStaged", { repoGitDir: REPO, added: JANE }],
        ["guard.consumeAllow", { repoGitDir: REPO }],
        ["guard.allowCommit", { repoGitDir: REPO }],
      ] as const) {
        const asked: unknown[] = [];
        const e = await commitFailure(
          callCommit(method, params, commitDeps(db, "approved", asked), kind),
        );
        expect(e.message).toStartWith("ERR_GUARD_FORBIDDEN_CLIENT");
        expect(asked).toEqual([]);
      }
    }
    expect(allowRows(db)).toHaveLength(1);
  });

  test("a gateway with no index is ERR_GUARD_UNAVAILABLE", async () => {
    const e = await commitFailure(
      callCommit("guard.consumeAllow", { repoGitDir: REPO }, undefined),
    );
    expect(e.message).toStartWith("ERR_GUARD_UNAVAILABLE");
  });
});
