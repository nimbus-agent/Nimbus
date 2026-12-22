import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { setGuardContext } from "../guard/guard-context.ts";
import { LocalIndex } from "../index/local-index.ts";
import type { ConsentCoordinator } from "./consent.ts";
import { GUARD_ALLOW_MS, guardRepoKey, matchCountText } from "./guard-commit-rpc.ts";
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
} from "./testing/guard-commit.test-helpers.ts";

let db: Database;
beforeEach(async () => {
  db = await builtIndex();
});
afterEach(() => {
  setGuardContext(undefined);
  db.close();
});

const dirty = [{ file: "f.ts", line: 1, text: `"${CUSTOMER_EMAIL}"` }];
const clean = [{ file: "f.ts", line: 1, text: "nothing here" }];

/**
 * What the CLI does for one commit: every chunk through `guard.checkStaged`, then, ONLY when a chunk matched,
 * one `guard.consumeAllow`. Returns whether the commit goes through.
 */
async function commit(chunks: unknown[][], now = NOW): Promise<boolean> {
  const d = commitDeps(db, "declined", [], { now: () => now });
  let matched = false;
  for (const added of chunks) {
    const out = (await callCommit("guard.checkStaged", { added }, d)) as { allowed: boolean };
    if (!out.allowed) matched = true;
  }
  if (!matched) return true;
  const used = (await callCommit("guard.consumeAllow", { repoGitDir: REPO }, d)) as {
    allowed: boolean;
  };
  return used.allowed;
}

async function allow(now = NOW): Promise<unknown> {
  return callCommit(
    "guard.allowCommit",
    { repoGitDir: REPO, matchCount: 2 },
    commitDeps(db, "approved", [], { now: () => now }),
  );
}

describe("guard.allowCommit and guard.consumeAllow", () => {
  test("after an approved allow the next commit goes through, and the one after is blocked again", async () => {
    const asked: unknown[] = [];
    expect(
      await callCommit(
        "guard.allowCommit",
        { repoGitDir: REPO, matchCount: 2 },
        commitDeps(db, "approved", asked),
      ),
    ).toEqual({ approved: true, expiresAt: NOW + GUARD_ALLOW_MS });
    expect(asked).toEqual([{ repository: REPO, matches: "2 matches" }]);
    expect(allowRows(db)).toEqual([{ repo_key: guardRepoKey(REPO), expires_at: NOW + 600_000 }]);
    expect(await commit([dirty])).toBe(true);
    expect(await commit([dirty])).toBe(false);
    const used = db.query("SELECT action_type, hitl_status, action_json FROM audit_log").all() as {
      action_type: string;
      hitl_status: string;
      action_json: string;
    }[];
    expect(used).toEqual([
      {
        action_type: "guard.allow.used",
        hitl_status: "not_required",
        action_json: JSON.stringify({ repository: REPO, repoKey: guardRepoKey(REPO) }),
      },
    ]);
  });

  test("a chunked commit spends the allowance exactly once", async () => {
    await allow();
    expect(await commit([dirty, clean, dirty, dirty])).toBe(true);
    expect(allowRows(db)).toEqual([]);
    const n = db
      .query("SELECT COUNT(*) AS n FROM audit_log WHERE action_type = 'guard.allow.used'")
      .get();
    expect(n).toEqual({ n: 1 });
    expect(await commit([clean, dirty])).toBe(false);
  });

  test("a clean commit leaves the allowance in place", async () => {
    await allow();
    expect(await commit([clean, clean])).toBe(true);
    expect(allowRows(db)).toHaveLength(1);
    expect(await commit([dirty])).toBe(true);
    expect(allowRows(db)).toEqual([]);
  });

  test("an allowance that expired 1 ms ago does not count, and is cleared", async () => {
    await allow(NOW);
    expect(await commit([dirty], NOW + GUARD_ALLOW_MS + 1)).toBe(false);
    expect(allowRows(db)).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM audit_log").get()).toEqual({ n: 0 });
  });

  test("an allowance is for one repository: another git dir is still blocked", async () => {
    await allow();
    const other = REPO.replace("shop", "other");
    const d = commitDeps(db, "declined");
    expect(await callCommit("guard.consumeAllow", { repoGitDir: other }, d)).toEqual({
      allowed: false,
    });
    expect(allowRows(db)).toHaveLength(1);
  });

  test("an answer other than approved writes no row and says why", async () => {
    for (const reason of ["declined", "no_answer", "not_a_person"] as const) {
      expect(
        await callCommit(
          "guard.allowCommit",
          { repoGitDir: REPO, matchCount: 1 },
          commitDeps(db, reason),
        ),
      ).toEqual({ approved: false, reason });
    }
    expect(allowRows(db)).toEqual([]);
  });

  test("bad params are -32602, before anyone is asked", async () => {
    const asked: unknown[] = [];
    for (const params of [
      undefined,
      {},
      { repoGitDir: REPO },
      { repoGitDir: "relative/.git", matchCount: 1 },
      { repoGitDir: "", matchCount: 1 },
      { repoGitDir: REPO, matchCount: 0 },
      { repoGitDir: REPO, matchCount: 1.5 },
      { repoGitDir: REPO, matchCount: 1, extra: true },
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
    expect(matchCountText(1)).toBe("1 match");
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
    await allow();
    for (const kind of ["mcp", "editor", "unknown", "http", "chatops", "fleet", "push"] as const) {
      for (const [method, params] of [
        ["guard.checkStaged", { added: dirty }],
        ["guard.consumeAllow", { repoGitDir: REPO }],
        ["guard.allowCommit", { repoGitDir: REPO, matchCount: 1 }],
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

  test("a person typing `allow this commit` allows the next commit; the prompt names the repo and the count", async () => {
    setGuardContext(COMMIT_CTX);
    const prompts: string[] = [];
    const ctx = ctxOf(
      "cli",
      { approved: true, typed: "allow this commit", answerSource: "human" },
      prompts,
    );
    const out = (await tryDispatchGuardRpc(
      ctx,
      "guard.allowCommit",
      { repoGitDir: REPO, matchCount: 3 },
      "c",
    )) as { approved: boolean; expiresAt: number };
    expect(out.approved).toBe(true);
    const prompt = prompts[0] ?? "";
    expect(prompt).toContain(REPO);
    expect(prompt).toContain("3 matches");
    expect(prompt).toContain("allow this commit");
    expect(allowRows(db)).toHaveLength(1);
    const gateRow = db.query("SELECT action_type, hitl_status FROM audit_log").all();
    expect(gateRow).toEqual([{ action_type: "guard.allow", hitl_status: "approved" }]);
    const check = (await tryDispatchGuardRpc(ctx, "guard.checkStaged", { added: dirty }, "c")) as {
      allowed: boolean;
    };
    expect(check.allowed).toBe(false);
    expect(await tryDispatchGuardRpc(ctx, "guard.consumeAllow", { repoGitDir: REPO }, "c")).toEqual(
      { allowed: true },
    );
    expect(
      await tryDispatchGuardRpc(ctx, "guard.show", { itemId: "zendesk:1" }, "c"),
    ).toMatchObject({ service: "zendesk" });
  });

  test("an `auto` answer, or the wrong text typed, writes no row", async () => {
    for (const answer of [
      { approved: true, typed: "allow this commit", answerSource: "auto" as const },
      { approved: true, typed: "allow", answerSource: "human" as const },
    ]) {
      const out = await tryDispatchGuardRpc(
        ctxOf("cli", answer),
        "guard.allowCommit",
        { repoGitDir: REPO, matchCount: 1 },
        "c",
      );
      expect(out).toEqual({
        approved: false,
        reason: answer.answerSource === "auto" ? "not_a_person" : "declined",
      });
    }
    expect(allowRows(db)).toEqual([]);
  });

  test("with no guard context the check is blocked: rebuilding", async () => {
    const ctx = ctxOf("cli", { approved: false, typed: "", answerSource: "human" });
    expect(await tryDispatchGuardRpc(ctx, "guard.checkStaged", { added: clean }, "c")).toEqual({
      allowed: false,
      matches: [],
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
