import type { Database } from "bun:sqlite";
import { isAbsolute } from "node:path";
import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { dbRun } from "../db/write.ts";
import type { GuardKind } from "../guard/extract.ts";
import type { GuardApprovalOutcome } from "../guard/guard-confirm.ts";
import type { GuardContext } from "../guard/guard-context.ts";
import { guardIsOutOfDate } from "../guard/guard-freshness.ts";
import { matchText } from "../guard/match.ts";
import type { RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import { isOwnerReadKind, isOwnerWriteKind } from "./_lib/owner-kinds.ts";
import { GuardRpcError } from "./guard-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";

/**
 * The commit check (Phase 12 Wave 5, the customer-data guard, slice 3). The CLI's pre-commit hook sends the
 * staged ADDED lines, in chunks, to `guard.checkStaged`; the gateway matches them against the fingerprints
 * and answers with where each match is and which record it comes from, never the value. When any chunk
 * matched, the CLI makes ONE final `guard.consumeAllow` call: an unexpired allowance for the repository
 * (granted by `guard.allowCommit` after the owner's typed, human-only approval) lets that one commit through
 * and is deleted. A clean commit never calls it, so it never spends an allowance. `guard.show` names a record.
 *
 * The repository key is the hex BLAKE3 of the absolute git dir the CLI sends (`repoGitDir`), computed here.
 * Every method is refused over LAN (the `guard` namespace) and absent from the renderer allowlist.
 */

/** How long an approved `guard.allowCommit` lets the next commit of the repository through. */
export const GUARD_ALLOW_MS = 600_000;
/** The most added lines one `guard.checkStaged` call takes; the CLI sends more as further calls. */
export const GUARD_STAGED_MAX_LINES = 5000;
const MAX_PATH_CHARS = 4096;

export const GUARD_COMMIT_METHODS: readonly string[] = [
  "guard.checkStaged",
  "guard.consumeAllow",
  "guard.allowCommit",
  "guard.show",
];

export interface GuardCommitDeps {
  db: Database;
  /** The owner's typed, human-only approval of the allowance, asked on the calling connection. */
  approve: (payload: GuardAllowPrompt) => Promise<GuardApprovalOutcome>;
  now: () => number;
  /** The guard's salt and the owner's own addresses; `undefined` before the guard is set up. */
  context: () => GuardContext | undefined;
}

/** What the owner is shown (and the gate's audit row keeps), readable. */
export interface GuardAllowPrompt {
  repository: string;
  matches: string;
}

export interface GuardStagedLine {
  file: string;
  line: number;
  text: string;
}

/** One match: where it is and which record holds the value. Never the value. */
export interface GuardStagedMatch {
  file: string;
  line: number;
  kind: GuardKind;
  service: string;
  itemId: string;
}

/**
 * `allowed` is true when this chunk matched nothing and the guard is current. `blocked: "rebuilding"`: the
 * fingerprints are out of date (or not set up), so nothing can be checked and the commit is blocked.
 */
export type GuardCheckStagedResult =
  | { allowed: boolean; matches: GuardStagedMatch[] }
  | { allowed: false; matches: []; blocked: "rebuilding" };

export type GuardAllowCommitResult =
  | { approved: true; expiresAt: number }
  | { approved: false; reason: Exclude<GuardApprovalOutcome, "approved"> };

export interface GuardShowResult {
  service: string;
  title: string;
  type: string;
}

/** The repository key: hex BLAKE3 of the git dir exactly as sent. */
export function guardRepoKey(repoGitDir: string): string {
  return bytesToHex(blake3(new TextEncoder().encode(repoGitDir)));
}

/** `1 match`, `3 matches`. */
export const matchCountText = (n: number): string =>
  `${String(n)} ${n === 1 ? "match" : "matches"}`;

function refuse(method: string): GuardRpcError {
  return new GuardRpcError(
    -32000,
    `ERR_GUARD_FORBIDDEN_CLIENT: ${method} is served only to the owner's CLI and desktop, on a connection that declared its kind`,
  );
}

function invalid(method: string, what: string): GuardRpcError {
  return new GuardRpcError(-32602, `${method}: ${what}`);
}

/** The params object with exactly the `required` keys, or a -32602. */
function paramsOf(
  method: string,
  params: unknown,
  required: readonly string[],
): Record<string, unknown> {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw invalid(method, `takes an object with ${required.join(", ")}`);
  }
  const keys = Object.keys(params);
  const stray = keys.filter((k) => !required.includes(k));
  if (stray.length > 0) {
    throw invalid(method, `takes only ${required.join(", ")} (got ${stray.join(", ")})`);
  }
  return params as Record<string, unknown>;
}

function repoGitDirOf(method: string, p: Record<string, unknown>): string {
  const dir = p["repoGitDir"];
  if (
    typeof dir !== "string" ||
    dir.length === 0 ||
    dir.length > MAX_PATH_CHARS ||
    !isAbsolute(dir)
  ) {
    throw invalid(method, "params.repoGitDir must be the repository's absolute git dir");
  }
  return dir;
}

function stagedLineOf(v: unknown, i: number): GuardStagedLine {
  const at = `params.added[${String(i)}]`;
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw invalid("guard.checkStaged", `${at} must be { file, line, text }`);
  }
  const { file, line, text, ...rest } = v as Record<string, unknown>;
  if (Object.keys(rest).length > 0) {
    throw invalid("guard.checkStaged", `${at} takes only file, line, text`);
  }
  if (typeof file !== "string" || file.length === 0 || file.length > MAX_PATH_CHARS) {
    throw invalid("guard.checkStaged", `${at}.file must be a non-empty path`);
  }
  if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1) {
    throw invalid("guard.checkStaged", `${at}.line must be a positive whole number`);
  }
  if (typeof text !== "string") throw invalid("guard.checkStaged", `${at}.text must be a string`);
  return { file, line, text };
}

function addedOf(params: unknown): GuardStagedLine[] {
  const added = paramsOf("guard.checkStaged", params, ["added"])["added"];
  if (!Array.isArray(added)) throw invalid("guard.checkStaged", "params.added must be an array");
  if (added.length > GUARD_STAGED_MAX_LINES) {
    throw invalid(
      "guard.checkStaged",
      `params.added takes at most ${String(GUARD_STAGED_MAX_LINES)} lines per call; send the rest in further calls`,
    );
  }
  return added.map(stagedLineOf);
}

/** Consecutive added lines of one file, joined with `\n`, so a passage wrapped over lines still matches. */
interface Block {
  file: string;
  lines: number[];
  starts: number[];
  text: string;
}

function blocksOf(added: readonly GuardStagedLine[]): Block[] {
  const blocks: Block[] = [];
  let cur: Block | undefined;
  for (const a of added) {
    const prevLine = cur?.lines.at(-1);
    if (
      cur === undefined ||
      cur.file !== a.file ||
      prevLine === undefined ||
      a.line !== prevLine + 1
    ) {
      cur = { file: a.file, lines: [a.line], starts: [0], text: a.text };
      blocks.push(cur);
      continue;
    }
    cur.starts.push(cur.text.length + 1);
    cur.lines.push(a.line);
    cur.text = `${cur.text}\n${a.text}`;
  }
  return blocks;
}

/** The line a match starting at `offset` begins on. */
function lineAt(block: Block, offset: number): number {
  let i = 0;
  while (
    i + 1 < block.starts.length &&
    (block.starts[i + 1] ?? Number.POSITIVE_INFINITY) <= offset
  ) {
    i += 1;
  }
  return block.lines[i] ?? block.lines[0] ?? 1;
}

/**
 * Fail-closed: with no guard context, or fingerprints out of date, nothing is checked and the commit is
 * blocked (`blocked: "rebuilding"`), naming nothing. The text is never logged, audited or echoed.
 */
function checkStaged(params: unknown, deps: GuardCommitDeps): GuardCheckStagedResult {
  const added = addedOf(params);
  const ctx = deps.context();
  if (ctx === undefined || guardIsOutOfDate(deps.db, ctx.salt)) {
    return { allowed: false, matches: [], blocked: "rebuilding" };
  }
  const matches: GuardStagedMatch[] = [];
  const seen = new Set<string>();
  for (const block of blocksOf(added)) {
    for (const m of matchText(deps.db, ctx, block.text)) {
      const line = lineAt(block, m.start);
      const key = `${block.file}\0${String(line)}\0${m.kind}\0${m.itemId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push({ file: block.file, line, kind: m.kind, service: m.service, itemId: m.itemId });
    }
  }
  return { allowed: matches.length === 0, matches };
}

/**
 * Spends the repository's allowance, if an unexpired one exists: deleted in the same statement that finds it,
 * so two hooks cannot both use one. An expired row is cleared and counts for nothing. Audited only when used.
 */
function consumeAllow(params: unknown, deps: GuardCommitDeps): { allowed: boolean } {
  const repoGitDir = repoGitDirOf(
    "guard.consumeAllow",
    paramsOf("guard.consumeAllow", params, ["repoGitDir"]),
  );
  const repoKey = guardRepoKey(repoGitDir);
  const now = deps.now();
  const used =
    dbRun(deps.db, "DELETE FROM guard_allow WHERE repo_key = ? AND expires_at > ?", [repoKey, now])
      .changes > 0;
  if (!used) {
    dbRun(deps.db, "DELETE FROM guard_allow WHERE repo_key = ?", [repoKey]);
    return { allowed: false };
  }
  appendAuditEntry(deps.db, {
    actionType: "guard.allow.used",
    hitlStatus: "not_required",
    actionJson: JSON.stringify({ repository: repoGitDir, repoKey }),
    timestamp: now,
  });
  return { allowed: true };
}

/**
 * Asks the owner (typed `allow this commit`, a person's answer only; the gate audits `guard.allow` and its
 * answer either way), then writes the allowance for `GUARD_ALLOW_MS` from the approval.
 */
async function allowCommit(
  params: unknown,
  deps: GuardCommitDeps,
): Promise<GuardAllowCommitResult> {
  const p = paramsOf("guard.allowCommit", params, ["repoGitDir", "matchCount"]);
  const repoGitDir = repoGitDirOf("guard.allowCommit", p);
  const matchCount = p["matchCount"];
  if (typeof matchCount !== "number" || !Number.isSafeInteger(matchCount) || matchCount < 1) {
    throw invalid("guard.allowCommit", "params.matchCount must be a positive whole number");
  }
  const outcome = await deps.approve({
    repository: repoGitDir,
    matches: matchCountText(matchCount),
  });
  if (outcome !== "approved") return { approved: false, reason: outcome };
  const expiresAt = deps.now() + GUARD_ALLOW_MS;
  dbRun(
    deps.db,
    `INSERT INTO guard_allow (repo_key, expires_at) VALUES (?, ?)
     ON CONFLICT(repo_key) DO UPDATE SET expires_at = excluded.expires_at`,
    [guardRepoKey(repoGitDir), expiresAt],
  );
  return { approved: true, expiresAt };
}

function show(params: unknown, deps: GuardCommitDeps): GuardShowResult {
  const itemId = paramsOf("guard.show", params, ["itemId"])["itemId"];
  if (typeof itemId !== "string" || itemId.length === 0 || itemId.length > 1024) {
    throw invalid("guard.show", "params.itemId must be a non-empty string");
  }
  const row = deps.db
    .query("SELECT service, title, type FROM item WHERE id = ?")
    .get(itemId) as GuardShowResult | null;
  if (row === null) {
    throw new GuardRpcError(-32000, "ERR_GUARD_UNKNOWN_ITEM: no item with that id in the index");
  }
  return { service: row.service, title: row.title, type: row.type };
}

/**
 * Route one commit-check call: the method, the CONNECTION's kind (never a param; `guard.show` an owner read
 * kind, the rest owner write kinds), the gateway's wiring, then the handler (params before anyone is asked).
 */
export async function dispatchGuardCommitRpc(
  method: string,
  params: unknown,
  callerKind: ClientKind,
  depsFor: () => GuardCommitDeps | undefined,
): Promise<
  RpcMissOrHit<
    GuardCheckStagedResult | { allowed: boolean } | GuardAllowCommitResult | GuardShowResult
  >
> {
  if (!GUARD_COMMIT_METHODS.includes(method)) return { kind: "miss" };
  const allowed =
    method === "guard.show" ? isOwnerReadKind(callerKind) : isOwnerWriteKind(callerKind);
  if (!allowed) throw refuse(method);
  const deps = depsFor();
  if (deps === undefined) {
    throw new GuardRpcError(-32000, "ERR_GUARD_UNAVAILABLE: this gateway has no local index");
  }
  if (method === "guard.checkStaged") return { kind: "hit", value: checkStaged(params, deps) };
  if (method === "guard.consumeAllow") return { kind: "hit", value: consumeAllow(params, deps) };
  if (method === "guard.allowCommit")
    return { kind: "hit", value: await allowCommit(params, deps) };
  return { kind: "hit", value: show(params, deps) };
}
