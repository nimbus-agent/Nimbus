import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { dbRun } from "../db/write.ts";
import { setGuardContext } from "../guard/guard-context.ts";
import { rebuildGuardFingerprints } from "../guard/guard-rebuild.ts";
import { LocalIndex } from "../index/local-index.ts";
import type { ConsentCoordinator } from "./consent.ts";
import {
  GUARD_ALLOW_MS,
  guardRepoKey,
  normalizeRepoGitDir,
  recordCountText,
} from "./guard-commit-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import type { ServerCtx } from "./server/context.ts";
import { tryDispatchGuardRpc } from "./server/dispatchers/guard-rpcs.ts";
import { RpcMethodError } from "./server/rpc-error.ts";
import {
  allowRows,
  builtIndex,
  COMMIT_CTX,
  CUSTOMER_EMAIL,
  callCommit,
  commitDeps,
  commitFailure,
  NOW,
  REPO,
  TICKET_PASSAGE,
} from "./testing/guard-commit.test-helpers.ts";

let db: Database;
beforeEach(async () => {
  db = await builtIndex();
  // A second customer record, so a commit can carry a record the owner did not approve.
  dbRun(
    db,
    "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES ('zendesk:2', 'zendesk', 'ticket', '2', 'Other', 'x', ?, 1, 1)",
    [JSON.stringify({ requester_email: "bob@other-cust.com" })],
  );
  await rebuildGuardFingerprints(db, COMMIT_CTX, { liveContext: () => COMMIT_CTX, fresh: true });
});
afterEach(() => {
  setGuardContext(undefined);
  db.close();
});

const jane = [{ file: "f.ts", line: 1, text: `"${CUSTOMER_EMAIL}"` }];
const bob = [{ file: "g.ts", line: 4, text: '"bob@other-cust.com"' }];
const clean = [{ file: "f.ts", line: 1, text: "nothing here" }];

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
    expect(await commit([jane])).toBe(false);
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
    expect(await commit([jane])).toBe(true);
    expect(await commit([jane])).toBe(false);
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
    expect(await commit([jane, clean, bob])).toBe(false);
    await allow();
    expect(await commit([clean, jane])).toBe(true);
    expect(allowRows(db)).toEqual([]);
  });

  test("a commit with a record the owner did not approve is blocked, and the allowance is kept", async () => {
    expect(await commit([jane])).toBe(false);
    await allow();
    expect(await commit([jane, bob])).toBe(false);
    expect(allowRows(db)).toHaveLength(1);
    expect(usedRows()).toEqual([]);
    // The approved commit still goes through afterwards.
    expect(await commit([jane])).toBe(true);
  });

  test("a different passage of an approved record is still the same record: (kind, itemId) is what is approved", async () => {
    expect(await commit([jane])).toBe(false);
    await allow();
    // A text match of the same item is a different kind: not covered by an email approval.
    expect(await commit([[{ file: "n.md", line: 1, text: TICKET_PASSAGE }]])).toBe(false);
    expect(allowRows(db)).toHaveLength(1);
  });

  test("a clean commit passes without spending the allowance, even when it ends the check", async () => {
    expect(await commit([jane])).toBe(false);
    await allow();
    expect(await commit([clean, clean])).toBe(true);
    expect(allowRows(db)).toHaveLength(1);
    expect(usedRows()).toEqual([]);
    expect(await commit([jane])).toBe(true);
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
    await commit([jane]);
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
    await commit([jane]);
    await allow();
    const id = await chunk(jane);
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

  test("ruling R4: two overlapping checks of one repo cannot make each other pass", async () => {
    // A's first chunk matches; B starts and is clean; A's later chunk is clean; A must still be blocked.
    const a = await chunk(jane);
    const b = await chunk(clean);
    expect(await chunk(clean, a)).toBe(a);
    expect(await end(b)).toBe(true);
    expect(await end(a)).toBe(false);
    // And the other way round: B's match never leaks into A, and A never ends B.
    const a2 = await chunk(clean);
    const b2 = await chunk(bob);
    expect(await end(a2)).toBe(true);
    expect(await end(b2)).toBe(false);
    const e = await commitFailure(end(a2));
    expect(e.message).toStartWith("ERR_GUARD_UNKNOWN_CHECK");
  });

  test("ruling R5: the prompt counts records, not matches: one record matched two ways is 1 record", async () => {
    const passage = [{ file: "n.md", line: 9, text: TICKET_PASSAGE }];
    expect(await commit([jane, passage])).toBe(false);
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
    expect(await commit([jane, passage])).toBe(true);
  });

  test("allowCommit asks about the repo's LATEST check that ended blocked", async () => {
    expect(await commit([jane])).toBe(false);
    expect(await commit([bob])).toBe(false);
    expect(await commit([clean])).toBe(true);
    const asked: unknown[] = [];
    await allow(NOW, asked);
    expect(asked).toEqual([
      {
        repository: normalizeRepoGitDir(REPO),
        allows: "1 record",
        records: ["zendesk:2 (zendesk)"],
      },
    ]);
    expect(await commit([bob])).toBe(true);
  });
});

describe("expiry", () => {
  test("at exactly 600000 ms the allowance has ended; 1 ms before it still counts", async () => {
    await commit([jane]);
    await allow(NOW);
    expect(await commit([jane], NOW + GUARD_ALLOW_MS)).toBe(false);
    expect(allowRows(db)).toEqual([]);
    await commit([jane]);
    await allow(NOW);
    expect(await commit([jane], NOW + GUARD_ALLOW_MS - 1)).toBe(true);
  });

  test("an allowance that expired 1 ms ago does not count, is cleared, and nothing is audited", async () => {
    await commit([jane]);
    await allow(NOW);
    expect(await commit([jane], NOW + GUARD_ALLOW_MS + 1)).toBe(false);
    expect(allowRows(db)).toEqual([]);
    expect(usedRows()).toEqual([]);
  });
});

describe("guard.allowCommit and guard.consumeAllow", () => {
  test("an allowance is for one repository: another git dir is still blocked", async () => {
    await commit([jane]);
    await allow();
    const other = REPO.replace("shop", "other");
    const d = commitDeps(db, "declined");
    const id = await chunk(jane, undefined, other);
    expect(await callCommit("guard.consumeAllow", { repoGitDir: other, checkId: id }, d)).toEqual({
      allowed: false,
    });
    expect(allowRows(db)).toHaveLength(1);
  });

  test("an answer other than approved writes no row and says why", async () => {
    await commit([jane]);
    for (const reason of ["declined", "no_answer", "not_a_person"] as const) {
      expect(
        await callCommit("guard.allowCommit", { repoGitDir: REPO }, commitDeps(db, reason)),
      ).toEqual({ approved: false, reason });
    }
    expect(allowRows(db)).toEqual([]);
  });

  test("bad params are -32602, before anyone is asked; a client's matchCount is refused", async () => {
    await commit([jane]);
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
    await commit([jane]);
    await allow();
    for (const kind of ["mcp", "editor", "unknown", "http", "chatops", "fleet", "push"] as const) {
      for (const [method, params] of [
        ["guard.checkStaged", { repoGitDir: REPO, added: jane }],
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

describe("through the server's dispatcher (the real gate)", () => {
  function ctxOf(
    kind: ClientKind,
    answer: { approved: boolean; typed: string; answerSource: "human" | "auto" },
    prompts: string[] = [],
  ): ServerCtx {
    const impl: ConsentCoordinator = {
      requestConsent: async () => ({ approved: true, answerSource: "human" }),
      requestConfirmedConsent: async (_c, p) => {
        prompts.push(p.prompt);
        return answer;
      },
      rejectAllPending: () => {},
      pendingCount: () => 0,
    };
    return {
      consentImpl: impl,
      options: { localIndex: new LocalIndex(db) },
      getClientKind: () => kind,
    } as unknown as ServerCtx;
  }

  async function blockedCommit(ctx: ServerCtx): Promise<unknown> {
    const out = (await tryDispatchGuardRpc(
      ctx,
      "guard.checkStaged",
      { repoGitDir: REPO, added: [...jane, ...bob] },
      "c",
    )) as { checkId: string };
    return tryDispatchGuardRpc(
      ctx,
      "guard.consumeAllow",
      { repoGitDir: REPO, checkId: out.checkId },
      "c",
    );
  }

  test("a person typing `allow this commit` allows the next commit; the prompt names the repo, N records and each record", async () => {
    setGuardContext(COMMIT_CTX);
    const prompts: string[] = [];
    const ctx = ctxOf(
      "cli",
      { approved: true, typed: "allow this commit", answerSource: "human" },
      prompts,
    );
    expect(await blockedCommit(ctx)).toEqual({ allowed: false });
    const out = (await tryDispatchGuardRpc(
      ctx,
      "guard.allowCommit",
      { repoGitDir: REPO },
      "c",
    )) as { approved: boolean; recordCount: number };
    expect(out).toMatchObject({ approved: true, recordCount: 2 });
    const prompt = prompts[0] ?? "";
    expect(prompt).toContain(normalizeRepoGitDir(REPO));
    expect(prompt).toContain("allows: 2 records");
    expect(prompt).toContain('records: ["zendesk:1 (zendesk)", "zendesk:2 (zendesk)"]');
    expect(prompt).not.toContain(CUSTOMER_EMAIL);
    expect(prompt).not.toContain("bob@");
    expect(prompt).toContain("allow this commit");
    const gateRow = db.query("SELECT action_type, hitl_status FROM audit_log").all();
    expect(gateRow).toEqual([{ action_type: "guard.allow", hitl_status: "approved" }]);
    expect(await blockedCommit(ctx)).toEqual({ allowed: true });
    expect(
      await tryDispatchGuardRpc(ctx, "guard.show", { itemId: "zendesk:1" }, "c"),
    ).toMatchObject({ service: "zendesk" });
  });

  test("an `auto` answer, or the wrong text typed, writes no row", async () => {
    setGuardContext(COMMIT_CTX);
    for (const answer of [
      { approved: true, typed: "allow this commit", answerSource: "auto" as const },
      { approved: true, typed: "allow", answerSource: "human" as const },
    ]) {
      const ctx = ctxOf("cli", answer);
      await blockedCommit(ctx);
      const out = await tryDispatchGuardRpc(ctx, "guard.allowCommit", { repoGitDir: REPO }, "c");
      expect(out).toEqual({
        approved: false,
        reason: answer.answerSource === "auto" ? "not_a_person" : "declined",
      });
    }
    expect(allowRows(db)).toEqual([]);
  });

  test("with no guard context the check is blocked: rebuilding", async () => {
    const ctx = ctxOf("cli", { approved: false, typed: "", answerSource: "human" });
    expect(
      await tryDispatchGuardRpc(ctx, "guard.checkStaged", { repoGitDir: REPO, added: clean }, "c"),
    ).toMatchObject({
      allowed: false,
      matches: [],
      total: 0,
      truncated: false,
      blocked: "rebuilding",
    });
  });

  test("mcp is refused with an RPC error", async () => {
    const ctx = ctxOf("mcp", { approved: true, typed: "allow this commit", answerSource: "human" });
    let caught: unknown;
    try {
      await tryDispatchGuardRpc(ctx, "guard.show", { itemId: "zendesk:1" }, "c");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcMethodError);
    expect((caught as RpcMethodError).message).toStartWith("ERR_GUARD_FORBIDDEN_CLIENT");
  });
});
