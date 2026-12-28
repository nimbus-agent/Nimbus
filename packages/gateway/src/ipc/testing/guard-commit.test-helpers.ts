/**
 * Shared by `ipc/guard-check-staged.test.ts`, `ipc/guard-check-staged.allow.test.ts`, `ipc/guard-check-staged.gate.test.ts` and
 * `security-invariants/i67-allow-human-only.test.ts`: an index whose guard fingerprints hold one customer
 * ticket (an email and a 12-word passage), built and current, and a direct caller of the commit-check RPCs.
 */
import { Database } from "bun:sqlite";
import { dbRun } from "../../db/write.ts";
import type { GuardApprovalOutcome } from "../../guard/guard-confirm.ts";
import type { GuardContext } from "../../guard/guard-context.ts";
import { rebuildGuardFingerprints } from "../../guard/guard-rebuild.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { dispatchGuardCommitRpc, type GuardCommitDeps } from "../guard-commit-rpc.ts";
import { type GuardCommitState, newGuardCommitState } from "../guard-commit-state.ts";
import { GuardRpcError } from "../guard-rpc.ts";
import type { ClientKind } from "../server/client-kind.ts";

export const COMMIT_CTX: GuardContext = {
  salt: new Uint8Array(32).fill(5),
  own: { domains: new Set(["acme.io"]), addresses: new Set() },
};
export const CUSTOMER_EMAIL = "jane@cust.com";
/** Twelve words of the ticket's body: any 8 consecutive of them are a stored text run. */
export const TICKET_PASSAGE =
  "Please refund my order because the parcel vanished somewhere between Leeds and Hull";
export const NOW = 1_800_000_000_000;
export const REPO = process.platform === "win32" ? "C:/work/shop/.git" : "/work/shop/.git";

/** The commit-check state every `commitDeps` of the current test shares; `builtIndex` starts a new one. */
export let commitState: GuardCommitState = newGuardCommitState();

/** A fresh index with the customer ticket, fingerprints built under `COMMIT_CTX` (so current). */
export async function builtIndex(): Promise<Database> {
  commitState = newGuardCommitState();
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  dbRun(
    db,
    "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES ('zendesk:1', 'zendesk', 'ticket', '1', 'Refund request', ?, ?, 1, 1)",
    [TICKET_PASSAGE, JSON.stringify({ requester_email: CUSTOMER_EMAIL })],
  );
  await rebuildGuardFingerprints(db, COMMIT_CTX, { liveContext: () => COMMIT_CTX });
  return db;
}

export function commitDeps(
  db: Database,
  outcome: GuardApprovalOutcome,
  asked: unknown[] = [],
  over: Partial<GuardCommitDeps> = {},
): GuardCommitDeps {
  return {
    db,
    approve: async (payload) => {
      asked.push(payload);
      return outcome;
    },
    now: () => NOW,
    context: () => COMMIT_CTX,
    state: commitState,
    ...over,
  };
}

export async function callCommit(
  method: string,
  params: unknown,
  d: GuardCommitDeps | undefined,
  kind: ClientKind = "cli",
): Promise<unknown> {
  const out = await dispatchGuardCommitRpc(method, params, kind, () => d);
  if (out.kind === "miss") throw new Error("miss");
  return out.value;
}

export async function commitFailure(p: Promise<unknown>): Promise<GuardRpcError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof GuardRpcError) return e;
    throw e;
  }
  throw new Error("did not throw");
}

export function allowRows(db: Database): { repo_key: string; expires_at: number }[] {
  return db.query("SELECT repo_key, expires_at FROM guard_allow").all() as {
    repo_key: string;
    expires_at: number;
  }[];
}

/** Added lines holding the first customer's email, the second customer's, and nothing. */
export const JANE = [{ file: "f.ts", line: 1, text: `"${CUSTOMER_EMAIL}"` }];
export const BOB = [{ file: "g.ts", line: 4, text: '"bob@other-cust.com"' }];
export const CLEAN = [{ file: "f.ts", line: 1, text: "nothing here" }];

/**
 * `builtIndex` plus a second customer record (`zendesk:2`, `bob@other-cust.com`), so a commit can carry a record
 * the owner did not approve.
 */
export async function builtIndexWithTwoCustomers(): Promise<Database> {
  const db = await builtIndex();
  dbRun(
    db,
    "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES ('zendesk:2', 'zendesk', 'ticket', '2', 'Other', 'x', ?, 1, 1)",
    [JSON.stringify({ requester_email: "bob@other-cust.com" })],
  );
  await rebuildGuardFingerprints(db, COMMIT_CTX, { liveContext: () => COMMIT_CTX, fresh: true });
  return db;
}
