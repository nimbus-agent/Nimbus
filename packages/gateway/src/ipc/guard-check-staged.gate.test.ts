import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { setGuardContext } from "../guard/guard-context.ts";
import { LocalIndex } from "../index/local-index.ts";
import type { ConsentCoordinator } from "./consent.ts";
import { normalizeRepoGitDir } from "./guard-commit-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import type { ServerCtx } from "./server/context.ts";
import { tryDispatchGuardRpc } from "./server/dispatchers/guard-rpcs.ts";
import { RpcMethodError } from "./server/rpc-error.ts";
import {
  allowRows,
  BOB,
  builtIndexWithTwoCustomers,
  CLEAN,
  COMMIT_CTX,
  CUSTOMER_EMAIL,
  JANE,
  REPO,
} from "./testing/guard-commit.test-helpers.ts";

/** The commit check through the server's dispatcher and the real executor gate (`runGuardApproval`). */

let db: Database;
beforeEach(async () => {
  db = await builtIndexWithTwoCustomers();
});
afterEach(() => {
  setGuardContext(undefined);
  db.close();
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
      { repoGitDir: REPO, added: [...JANE, ...BOB] },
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
      await tryDispatchGuardRpc(ctx, "guard.checkStaged", { repoGitDir: REPO, added: CLEAN }, "c"),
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
