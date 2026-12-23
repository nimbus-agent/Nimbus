import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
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
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import type { RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import { isOwnerReadKind, isOwnerWriteKind } from "./_lib/owner-kinds.ts";
import { blocksOf, type GuardStagedLine, honeytokenLines, lineAt } from "./guard-commit-lines.ts";
import {
  evictOverLimit,
  GUARD_CHECK_TTL_MS,
  type GuardCommitState,
  type GuardMatchSet,
  type GuardPendingCheck,
  isCoveredBy,
  matchKey,
  sweepExpiredChecks,
} from "./guard-commit-state.ts";
import { GuardRpcError } from "./guard-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";

/**
 * The commit check (Phase 12 Wave 5, the customer-data guard, slice 3). The CLI's pre-commit hook sends the
 * staged ADDED lines, in chunks, to `guard.checkStaged`: the first call mints a random `checkId` that every
 * later chunk and the end of the check send back (ruling R4). The gateway matches the lines against the
 * fingerprints, answers with where each match is and which record it comes from (never the value), and keeps
 * the check's match keys (`kind:itemId`). The CLI then makes ONE `guard.consumeAllow { checkId }`: a check
 * with no match passes and spends nothing; otherwise it passes only when an
 * unexpired allowance exists AND every match key is in the set the owner approved (ruling R1), and the
 * allowance is spent; else it is blocked, the allowance is kept, and its records become what
 * `guard.allowCommit` asks the owner (typed, human-only) to allow, each named (ruling R5). `guard.show` names
 * a record.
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

/**
 * What the owner is shown (and the gate's audit row keeps), readable (ruling R5): the repository, how many
 * records, and each record as `<itemId> (<service>)`. Ids and services only, never a value.
 */
export interface GuardAllowPrompt {
  repository: string;
  allows: string;
  records: string[];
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
 * `allowed` is true when this chunk matched nothing new and the guard is current. `matches` lists at most
 * `GUARD_STAGED_MAX_MATCHES` of the locations new to the check; `total` counts every new one (so the totals of
 * a check's replies add up exactly), `truncated` says some were left out.
 * `blocked: "rebuilding"`: the fingerprints are out of date (or not set up), so nothing was checked.
 * `blocked: "honeytoken"` (I69): a planted decoy is in the lines `honeytokens` names; the check cannot pass.
 */
export type GuardCheckStagedResult =
  | {
      checkId: string;
      allowed: boolean;
      matches: GuardStagedMatch[];
      total: number;
      truncated: boolean;
    }
  | (NothingChecked & { checkId: string } & (
        | { blocked: "rebuilding" }
        | { blocked: "honeytoken"; honeytokens: { file: string; line: number }[] }
      ));

const NOTHING_CHECKED = { allowed: false, matches: [], total: 0, truncated: false } as const;
type NothingChecked = typeof NOTHING_CHECKED;

/** The most records one allowance may cover: more than the owner can read is not an approval (ruling R6). */
export const GUARD_ALLOW_MAX_RECORDS = 200;
export const GUARD_ALLOW_TOO_MANY = "too many records to review; split the commit";

export type GuardAllowCommitResult =
  | { approved: true; expiresAt: number; recordCount: number }
  | {
      approved: false;
      reason: Exclude<GuardApprovalOutcome, "approved"> | typeof GUARD_ALLOW_TOO_MANY;
    };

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

/** `1 record`, `3 records`. */
export const recordCountText = (n: number): string =>
  `${String(n)} ${n === 1 ? "record" : "records"}`;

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
  const lines = added.map((l, i) => stagedLineOf(l, i));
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

function unknownCheck(): GuardRpcError {
  return new GuardRpcError(
    -32000,
    "ERR_GUARD_UNKNOWN_CHECK: no check with that id is in progress for this repository (it ended, expired after 15 minutes, or the gateway restarted); run the check again",
  );
}

function checkIdOf(
  method: string,
  p: Record<string, unknown>,
  required: boolean,
): string | undefined {
  const id = p["checkId"];
  if (id === undefined && !required) return undefined;
  if (typeof id !== "string" || id.length === 0 || id.length > 64) {
    throw invalid(method, "params.checkId must be the id the check's first call returned");
  }
  return id;
}

/** The check `checkId` names, unexpired and of this repository, or a fail-closed `ERR_GUARD_UNKNOWN_CHECK`. */
function pendingFor(deps: GuardCommitDeps, checkId: string, repoKey: string): GuardPendingCheck {
  const check = deps.state.pending.get(checkId);
  if (check?.repoKey !== repoKey) throw unknownCheck();
  if (deps.now() - check.startedAt >= GUARD_CHECK_TTL_MS) {
    deps.state.pending.delete(checkId);
    throw unknownCheck();
  }
  return check;
}

/** A new check of `repoKey` under a fresh random id; expired checks are forgotten first. */
function startCheck(deps: GuardCommitDeps, repoKey: string): string {
  const checkId = randomUUID();
  const check: GuardPendingCheck = {
    repoKey,
    startedAt: deps.now(),
    keys: new Set(),
    records: new Map(),
    seen: new Set(),
  };
  deps.state.pending.set(checkId, check);
  evictOverLimit(deps.state, repoKey);
  return checkId;
}

/**
 * Fail-closed: with no guard context, or fingerprints out of date, nothing is checked and the commit is
 * blocked (`blocked: "rebuilding"`), naming nothing, and the check is ended. Without `checkId` the call starts
 * a check; with one, an unknown or expired id (a gateway restart, another check's id) is refused, so earlier
 * chunks' matches are never forgotten or mixed with another check's. The text is never logged, audited or echoed.
 */
function checkStaged(params: unknown, deps: GuardCommitDeps): GuardCheckStagedResult {
  const p = paramsOf("guard.checkStaged", params, ["repoGitDir", "added", "checkId"]);
  const repo = repoOf("guard.checkStaged", p, deps.platform ?? process.platform);
  const added = addedOf(p);
  const given = checkIdOf("guard.checkStaged", p, false);
  const checkId = given ?? startCheck(deps, repo.key);
  const check = pendingFor(deps, checkId, repo.key);
  const honeytokens = honeytokenLines(added, GUARD_STAGED_MAX_MATCHES);
  if (honeytokens.length > 0) {
    check.honeytoken = true;
    return { ...NOTHING_CHECKED, checkId, blocked: "honeytoken", honeytokens };
  }
  const ctx = deps.context();
  if (ctx === undefined || guardIsOutOfDate(deps.db, ctx.salt)) {
    deps.state.pending.delete(checkId);
    return { ...NOTHING_CHECKED, checkId, blocked: "rebuilding" };
  }
  const matches: GuardStagedMatch[] = [];
  let total = 0;
  for (const block of blocksOf(added)) {
    for (const m of matchText(deps.db, ctx, block.text)) {
      const line = lineAt(block, m.start);
      const where = `${block.file}\0${String(line)}\0${m.kind}\0${m.itemId}`;
      if (check.seen.has(where)) continue; // reported by this check already, in this chunk or an earlier one
      check.seen.add(where);
      check.keys.add(matchKey(m.kind, m.itemId));
      check.records.set(m.itemId, m.service);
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
  return { checkId, allowed: total === 0, matches, total, truncated: total > matches.length };
}

/**
 * Ends the commit's check. No match: passes, spends nothing. Otherwise it passes only when the repository has
 * an unexpired allowance AND every match key is in the set the owner approved; then the allowance is deleted
 * (in the statement that finds it, so two hooks cannot both use one) and `guard.allow.used` is audited. Else
 * the commit is blocked, the allowance kept, and its records are what `guard.allowCommit` will ask about. An
 * unknown or expired `checkId` fails closed (`ERR_GUARD_UNKNOWN_CHECK`), and so does a guard that went out of
 * date since the check (`blocked: "rebuilding"`): the allowance is kept and the commit needs a new check.
 */
function consumeAllow(
  params: unknown,
  deps: GuardCommitDeps,
): { allowed: boolean; blocked?: "rebuilding" | "honeytoken" } {
  const p = paramsOf("guard.consumeAllow", params, ["repoGitDir", "checkId"]);
  const repo = repoOf("guard.consumeAllow", p, deps.platform ?? process.platform);
  const checkId = checkIdOf("guard.consumeAllow", p, true) ?? "";
  const check = pendingFor(deps, checkId, repo.key);
  deps.state.pending.delete(checkId);
  if (check.honeytoken === true) return { allowed: false, blocked: "honeytoken" };
  const ctx = deps.context();
  if (ctx === undefined || guardIsOutOfDate(deps.db, ctx.salt)) {
    return { allowed: false, blocked: "rebuilding" };
  }
  const keys = check.keys;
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
    deps.state.blocked.set(repo.key, { keys, records: check.records });
    return { allowed: false };
  }
  deps.state.approved.delete(repo.key);
  deps.state.blocked.delete(repo.key);
  appendAuditEntry(deps.db, {
    actionType: "guard.allow.used",
    hitlStatus: "not_required",
    actionJson: JSON.stringify({
      repository: repo.dir,
      repoKey: repo.key,
      matchCount: keys.size,
      recordCount: check.records.size,
    }),
    timestamp: now,
  });
  return { allowed: true };
}

/**
 * Asks the owner to allow the records of the repository's latest check that ended blocked (the gateway's own
 * record, never the client's), naming each (ruling R5): typed `allow this commit`, a person's answer only; the
 * gate audits `guard.allow` and its answer either way, and a set over 200 records is refused unasked and
 * audited here. An approval writes the allowance for `GUARD_ALLOW_MS`
 * and binds it to exactly the match keys of the set shown, even if another check ends blocked meanwhile.
 */
async function allowCommit(
  params: unknown,
  deps: GuardCommitDeps,
): Promise<GuardAllowCommitResult> {
  const p = paramsOf("guard.allowCommit", params, ["repoGitDir"]);
  const repo = repoOf("guard.allowCommit", p, deps.platform ?? process.platform);
  const set: GuardMatchSet | undefined = deps.state.blocked.get(repo.key);
  if (set === undefined || set.keys.size === 0) {
    throw new GuardRpcError(
      -32000,
      "ERR_GUARD_NOTHING_TO_ALLOW: no commit of this repository has been blocked since the gateway started; run git commit first",
    );
  }
  // Refused before anyone is asked: the owner could not review the list (ruling R6). Audited all the same.
  if (set.records.size > GUARD_ALLOW_MAX_RECORDS) {
    appendAuditEntry(deps.db, {
      actionType: "guard.allow",
      hitlStatus: "rejected",
      actionJson: JSON.stringify({
        repository: repo.dir,
        refused: GUARD_ALLOW_TOO_MANY,
        recordCount: set.records.size,
      }),
      timestamp: deps.now(),
    });
    return { approved: false, reason: GUARD_ALLOW_TOO_MANY };
  }
  const records = [...set.records]
    .map(([itemId, service]) => `${itemId} (${service})`)
    .sort(codeUnitCompare);
  const outcome = await deps.approve({
    repository: repo.dir,
    allows: recordCountText(set.records.size),
    records,
  });
  if (outcome !== "approved") return { approved: false, reason: outcome };
  const expiresAt = deps.now() + GUARD_ALLOW_MS;
  dbRun(
    deps.db,
    `INSERT INTO guard_allow (repo_key, expires_at) VALUES (?, ?)
     ON CONFLICT(repo_key) DO UPDATE SET expires_at = excluded.expires_at`,
    [repo.key, expiresAt],
  );
  deps.state.approved.set(repo.key, new Set(set.keys));
  return { approved: true, expiresAt, recordCount: set.records.size };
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
  sweepExpiredChecks(deps.state, deps.now()); // ruling R7: on every call
  if (method === "guard.checkStaged") return { kind: "hit", value: checkStaged(params, deps) };
  if (method === "guard.consumeAllow") return { kind: "hit", value: consumeAllow(params, deps) };
  if (method === "guard.allowCommit") {
    return { kind: "hit", value: await allowCommit(params, deps) };
  }
  return { kind: "hit", value: show(params, deps) };
}
