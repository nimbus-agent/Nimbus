import type { Database } from "bun:sqlite";
import { posix, win32 } from "node:path";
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
import { type GuardCommitState, isCoveredBy, matchKey } from "./guard-commit-state.ts";
import { GuardRpcError } from "./guard-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";

/**
 * The commit check (Phase 12 Wave 5, the customer-data guard, slice 3). The CLI's pre-commit hook sends the
 * staged ADDED lines, in chunks, to `guard.checkStaged` (`first: true` on a commit's first chunk); the gateway
 * matches them against the fingerprints, answers with where each match is and which record it comes from
 * (never the value), and keeps the commit's match keys (`kind:itemId`). The CLI then makes ONE
 * `guard.consumeAllow`: a commit with no match passes and spends nothing; otherwise it passes only when an
 * unexpired allowance exists AND every match key is in the set the owner approved (ruling R1), and the
 * allowance is spent; else it is blocked, the allowance is kept, and its keys become what `guard.allowCommit`
 * asks the owner (typed, human-only) to allow. `guard.show` names a record.
 *
 * The repository key is the hex BLAKE3 of the normalised absolute git dir (`repoGitDir`, ruling R3).
 * Every method is refused over LAN (the `guard` namespace) and absent from the renderer allowlist.
 */

/** How long an approved `guard.allowCommit` lets the next commit of the repository through. */
export const GUARD_ALLOW_MS = 600_000;
/** The most added lines one `guard.checkStaged` call takes; the CLI sends more as further calls. */
export const GUARD_STAGED_MAX_LINES = 5000;
/**
 * The most UTF-8 bytes of added text one `guard.checkStaged` call takes (256 KiB, a quarter of the 1 MiB
 * frame). It bounds the synchronous matching one call does (512 KiB of prose measured about 280 ms on a dev
 * machine, so half that). A longer single line is sent as several entries.
 */
export const GUARD_STAGED_MAX_BYTES = 262_144;
/** The most matches one reply lists (ruling R2); `total` counts them all. */
export const GUARD_STAGED_MAX_MATCHES = 200;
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
  /** One per gateway: the pending, blocked and approved match keys per repository. */
  state: GuardCommitState;
  /** The path rules `repoGitDir` is normalised under (the gateway's own platform). */
  platform?: NodeJS.Platform;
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
 * `allowed` is true when this chunk matched nothing and the guard is current. `matches` lists at most
 * `GUARD_STAGED_MAX_MATCHES`; `total` counts every one, `truncated` says some were left out.
 * `blocked: "rebuilding"`: the fingerprints are out of date (or not set up), so nothing was checked.
 */
export type GuardCheckStagedResult =
  | { allowed: boolean; matches: GuardStagedMatch[]; total: number; truncated: boolean }
  | { allowed: false; matches: []; total: 0; truncated: false; blocked: "rebuilding" };

export type GuardAllowCommitResult =
  | { approved: true; expiresAt: number; matchCount: number }
  | { approved: false; reason: Exclude<GuardApprovalOutcome, "approved"> };

export interface GuardShowResult {
  service: string;
  title: string;
  type: string;
}

/**
 * `repoGitDir` resolved (`.` and `..` removed); on Windows also lower-cased with backslashes, since NTFS
 * paths are case-insensitive and `C:/x` and `C:\x` name one directory (ruling R3).
 */
export function normalizeRepoGitDir(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32" ? win32.resolve(dir).toLowerCase() : posix.resolve(dir);
}

/** The repository key: hex BLAKE3 of the normalised git dir. */
export function guardRepoKey(
  repoGitDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return bytesToHex(blake3(new TextEncoder().encode(normalizeRepoGitDir(repoGitDir, platform))));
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

/** The params object with only the `allowed` keys, or a -32602. Each handler checks its required ones. */
function paramsOf(
  method: string,
  params: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw invalid(method, `takes an object with ${allowed.join(", ")}`);
  }
  const stray = Object.keys(params).filter((k) => !allowed.includes(k));
  if (stray.length > 0) {
    throw invalid(method, `takes only ${allowed.join(", ")} (got ${stray.join(", ")})`);
  }
  return params as Record<string, unknown>;
}

/** The repository key of `params.repoGitDir` (absolute, under the gateway's path rules), or a -32602. */
function repoOf(
  method: string,
  p: Record<string, unknown>,
  platform: NodeJS.Platform,
): { dir: string; key: string } {
  const dir = p["repoGitDir"];
  const abs = platform === "win32" ? win32.isAbsolute : posix.isAbsolute;
  if (typeof dir !== "string" || dir.length === 0 || dir.length > MAX_PATH_CHARS || !abs(dir)) {
    throw invalid(method, "params.repoGitDir must be the repository's absolute git dir");
  }
  return { dir: normalizeRepoGitDir(dir, platform), key: guardRepoKey(dir, platform) };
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

function addedOf(p: Record<string, unknown>): GuardStagedLine[] {
  const added = p["added"];
  if (!Array.isArray(added)) throw invalid("guard.checkStaged", "params.added must be an array");
  if (added.length > GUARD_STAGED_MAX_LINES) {
    throw invalid(
      "guard.checkStaged",
      `params.added takes at most ${String(GUARD_STAGED_MAX_LINES)} lines per call; send the rest in further calls`,
    );
  }
  const lines = added.map(stagedLineOf);
  let bytes = 0;
  for (const l of lines) bytes += Buffer.byteLength(l.text, "utf8");
  if (bytes > GUARD_STAGED_MAX_BYTES) {
    throw invalid(
      "guard.checkStaged",
      `params.added holds ${String(bytes)} bytes of text; one call takes at most ${String(GUARD_STAGED_MAX_BYTES)} (256 KiB), so send it in smaller chunks`,
    );
  }
  return lines;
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

function firstOf(p: Record<string, unknown>): boolean {
  const first = p["first"];
  if (first !== undefined && typeof first !== "boolean") {
    throw invalid("guard.checkStaged", "params.first must be a boolean");
  }
  return first === true;
}

/**
 * Fail-closed: with no guard context, or fingerprints out of date, nothing is checked and the commit is
 * blocked (`blocked: "rebuilding"`), naming nothing. A later chunk with no check in progress (a gateway
 * restart mid-commit) is refused, so earlier chunks' matches are never forgotten. The text is never logged,
 * audited or echoed.
 */
function checkStaged(params: unknown, deps: GuardCommitDeps): GuardCheckStagedResult {
  const p = paramsOf("guard.checkStaged", params, ["repoGitDir", "added", "first"]);
  const repo = repoOf("guard.checkStaged", p, deps.platform ?? process.platform);
  const added = addedOf(p);
  const first = firstOf(p);
  if (first) deps.state.pending.set(repo.key, new Set());
  const keys = deps.state.pending.get(repo.key);
  if (keys === undefined) {
    throw new GuardRpcError(
      -32000,
      "ERR_GUARD_CHECK_NOT_STARTED: no check of this commit is in progress (the gateway may have restarted); run the check again from its first chunk",
    );
  }
  const ctx = deps.context();
  if (ctx === undefined || guardIsOutOfDate(deps.db, ctx.salt)) {
    deps.state.pending.delete(repo.key);
    return { allowed: false, matches: [], total: 0, truncated: false, blocked: "rebuilding" };
  }
  const matches: GuardStagedMatch[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const block of blocksOf(added)) {
    for (const m of matchText(deps.db, ctx, block.text)) {
      const line = lineAt(block, m.start);
      const where = `${block.file}\0${String(line)}\0${m.kind}\0${m.itemId}`;
      if (seen.has(where)) continue;
      seen.add(where);
      keys.add(matchKey(m.kind, m.itemId));
      total += 1;
      if (matches.length < GUARD_STAGED_MAX_MATCHES) {
        matches.push({
          file: block.file,
          line,
          kind: m.kind,
          service: m.service,
          itemId: m.itemId,
        });
      }
    }
  }
  return { allowed: total === 0, matches, total, truncated: total > matches.length };
}

/**
 * Ends the commit's check. No match: passes, spends nothing. Otherwise it passes only when the repository has
 * an unexpired allowance AND every match key is in the set the owner approved; then the allowance is deleted
 * (in the statement that finds it, so two hooks cannot both use one) and `guard.allow.used` is audited. Else
 * the commit is blocked, the allowance kept, and its keys are what `guard.allowCommit` will ask about.
 */
function consumeAllow(params: unknown, deps: GuardCommitDeps): { allowed: boolean } {
  const p = paramsOf("guard.consumeAllow", params, ["repoGitDir"]);
  const repo = repoOf("guard.consumeAllow", p, deps.platform ?? process.platform);
  const keys = deps.state.pending.get(repo.key);
  deps.state.pending.delete(repo.key);
  if (keys === undefined) {
    throw new GuardRpcError(
      -32000,
      "ERR_GUARD_CHECK_NOT_STARTED: no check of this commit is in progress (the gateway may have restarted); run the check again",
    );
  }
  if (keys.size === 0) return { allowed: true };
  const now = deps.now();
  const approved = deps.state.approved.get(repo.key);
  const covered = approved !== undefined && isCoveredBy(keys, approved);
  const used =
    covered &&
    dbRun(deps.db, "DELETE FROM guard_allow WHERE repo_key = ? AND expires_at > ?", [repo.key, now])
      .changes > 0;
  if (!used) {
    const expired = dbRun(
      deps.db,
      "DELETE FROM guard_allow WHERE repo_key = ? AND expires_at <= ?",
      [repo.key, now],
    );
    if (expired.changes > 0) deps.state.approved.delete(repo.key);
    deps.state.blocked.set(repo.key, keys);
    return { allowed: false };
  }
  deps.state.approved.delete(repo.key);
  deps.state.blocked.delete(repo.key);
  appendAuditEntry(deps.db, {
    actionType: "guard.allow.used",
    hitlStatus: "not_required",
    actionJson: JSON.stringify({ repository: repo.dir, repoKey: repo.key, matchCount: keys.size }),
    timestamp: now,
  });
  return { allowed: true };
}

/**
 * Asks the owner to allow the matches of the repository's last blocked commit (the count comes from the
 * gateway's own record, never the client): typed `allow this commit`, a person's answer only; the gate audits
 * `guard.allow` and its answer either way. An approval writes the allowance for `GUARD_ALLOW_MS` and binds it
 * to exactly that set of match keys.
 */
async function allowCommit(
  params: unknown,
  deps: GuardCommitDeps,
): Promise<GuardAllowCommitResult> {
  const p = paramsOf("guard.allowCommit", params, ["repoGitDir"]);
  const repo = repoOf("guard.allowCommit", p, deps.platform ?? process.platform);
  const keys = deps.state.blocked.get(repo.key);
  if (keys === undefined || keys.size === 0) {
    throw new GuardRpcError(
      -32000,
      "ERR_GUARD_NOTHING_TO_ALLOW: no commit of this repository has been blocked since the gateway started; run git commit first",
    );
  }
  const outcome = await deps.approve({ repository: repo.dir, matches: matchCountText(keys.size) });
  if (outcome !== "approved") return { approved: false, reason: outcome };
  const expiresAt = deps.now() + GUARD_ALLOW_MS;
  dbRun(
    deps.db,
    `INSERT INTO guard_allow (repo_key, expires_at) VALUES (?, ?)
     ON CONFLICT(repo_key) DO UPDATE SET expires_at = excluded.expires_at`,
    [repo.key, expiresAt],
  );
  deps.state.approved.set(repo.key, new Set(keys));
  return { approved: true, expiresAt, matchCount: keys.size };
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
  if (method === "guard.allowCommit") {
    return { kind: "hit", value: await allowCommit(params, deps) };
  }
  return { kind: "hit", value: show(params, deps) };
}
