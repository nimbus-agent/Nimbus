import type { IPCClient } from "../ipc-client/index.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { OWNER_NOT_APPROVED_EXIT, ownerNoLine } from "../lib/owner-terminal.ts";
import type { RunTool } from "../lib/run-git.ts";
import { GatewayNotRunningError, type WithGatewayIpcOptions } from "../lib/with-gateway-ipc.ts";
import {
  chunkAdded,
  readStagedAdditions,
  repoGitDirOf,
  STAGED_MAX_BYTES,
  type StagedLine,
} from "./guard-diff.ts";

/**
 * `nimbus guard check-staged`, `nimbus guard allow` and `nimbus guard show <item-id>` (Phase 12 Wave 5, the
 * customer-data guard, slice 3). `check-staged` is what the pre-commit hook runs: it reads the staged ADDED
 * lines, sends them to the gateway's `guard.checkStaged` in chunks under one gateway-minted `checkId`, and
 * blocks the commit (exit 1) when any line holds customer data the guard knows, unless the owner allowed
 * exactly those records. With `--commit` (the hook, ruling R14) the check always ends with one
 * `guard.consumeAllow` (ruling R13), which spends an allowance only on a match; without it, it is a dry run
 * that reports the matches and never ends the check or spends anything. Any error, an unexpected reply or a
 * guard that is rebuilding also blocks: the check fails closed.
 */

/** The most match lines printed; the rest are counted. */
const PRINT_MAX = 200;

export const BLOCKED_LINE =
  "Blocked: staged changes contain customer data. To commit anyway, run in your own terminal: nimbus guard allow";
export const NEW_MATCH_NOTE =
  "An allowance covers only the records it was given for: a commit with a new match is blocked again and needs a new nimbus guard allow.";
export const REBUILDING_LINE =
  "Blocked: the customer-data guard is rebuilding; try again when `nimbus guard status` shows it built, or skip this check with git commit --no-verify";
export const gatewayDownLine = (startCommand: string): string =>
  `Nimbus gateway is not running; start it with ${startCommand}, or skip this check with git commit --no-verify`;
export const HONEYTOKEN_LINE =
  "Blocked: the staged changes contain a credential that nimbus honeytoken planted. Take it out; nimbus guard allow does not cover it.";
export const DRY_RUN_LINE =
  "Dry run: staged changes contain customer data; nothing was ended or spent. git commit runs the real check (nimbus guard check-staged --commit).";
export const CHECK_FAILED_LINE =
  "Blocked: the customer-data check could not finish. Try again, or skip this check with git commit --no-verify";

interface Match {
  file: string;
  line: number;
  kind: string;
  service: string;
  itemId: string;
}

interface Place {
  file: string;
  line: number;
}

type CheckReply =
  | { checkId: string; matches: Match[]; total: number; blocked?: undefined }
  | { checkId: string; blocked: "rebuilding" }
  | { checkId: string; blocked: "honeytoken"; honeytokens: Place[] };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isPlace = (v: unknown): v is Place =>
  isRecord(v) && typeof v["file"] === "string" && typeof v["line"] === "number";

function isMatch(v: unknown): v is Match {
  return (
    isRecord(v) &&
    typeof v["file"] === "string" &&
    typeof v["line"] === "number" &&
    typeof v["kind"] === "string" &&
    typeof v["service"] === "string" &&
    typeof v["itemId"] === "string"
  );
}

/** The reply's shape, or `undefined` for anything unexpected (which blocks). */
function checkReplyOf(v: unknown): CheckReply | undefined {
  if (!isRecord(v) || typeof v["checkId"] !== "string" || v["checkId"] === "") return undefined;
  const { matches, total, blocked, honeytokens } = v;
  if (blocked === "rebuilding") return { checkId: v["checkId"], blocked };
  if (blocked === "honeytoken") {
    return Array.isArray(honeytokens) && honeytokens.every(isPlace)
      ? { checkId: v["checkId"], blocked, honeytokens }
      : undefined;
  }
  if (blocked !== undefined || !Array.isArray(matches) || !matches.every(isMatch)) return undefined;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < matches.length) {
    return undefined;
  }
  return { checkId: v["checkId"], matches, total };
}

/**
 * The serialized size of a `guard.checkStaged` request with no lines (its id, method, repository and check
 * id, plus a margin), so the lines' budget keeps the whole request under 256 KiB as sent (ruling R11).
 */
function envelopeBytes(repoGitDir: string): number {
  const empty = {
    jsonrpc: "2.0",
    id: "x".repeat(64),
    method: "guard.checkStaged",
    params: { repoGitDir, checkId: "x".repeat(64), added: [] },
  };
  return Buffer.byteLength(JSON.stringify(empty), "utf8") + 1024;
}

export class GuardCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardCheckError";
  }
}

export interface StagedIo {
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
}

/** What the chunks of one check found: its id, the matches to print and how many there are in all. */
interface SentCheck {
  checkId: string | undefined;
  shown: Match[];
  total: number;
}

/**
 * Sends the added lines to `guard.checkStaged` in chunks, the first starting the check, the rest naming its
 * `checkId`. The gateway counts each location once per check (a resent run's lines included), so the
 * replies' `total`s add up exactly; `seen` only keeps a match from being printed twice. A `blocked` reply
 * (the guard is out of date, or a planted decoy is staged) ends the sending: the commit cannot pass.
 */
async function sendChunks(
  c: Pick<IPCClient, "call">,
  repoGitDir: string,
  added: readonly StagedLine[],
): Promise<SentCheck | Exclude<CheckReply, { blocked?: undefined }>> {
  const sent: SentCheck = { checkId: undefined, shown: [], total: 0 };
  const seen = new Set<string>();
  const maxBytes = STAGED_MAX_BYTES - envelopeBytes(repoGitDir);
  for (const chunk of chunkAdded(added, { maxBytes })) {
    const checkId = sent.checkId;
    const reply = checkReplyOf(
      await c.call("guard.checkStaged", {
        repoGitDir,
        added: chunk,
        ...(checkId === undefined ? {} : { checkId }),
      }),
    );
    if (reply === undefined) throw new GuardCheckError("the gateway sent an unexpected reply");
    if (checkId !== undefined && reply.checkId !== checkId) {
      throw new GuardCheckError("the gateway answered for another check");
    }
    if (reply.blocked !== undefined) return reply;
    sent.checkId = reply.checkId;
    sent.total += reply.total;
    keepShown(sent, seen, reply.matches);
  }
  return sent;
}

/** Adds the matches not printed yet to `sent.shown`, up to `PRINT_MAX`. */
function keepShown(sent: SentCheck, seen: Set<string>, matches: readonly Match[]): void {
  for (const m of matches) {
    const key = `${m.file}\0${String(m.line)}\0${m.kind}\0${m.itemId}`;
    if (!seen.has(key) && sent.shown.length < PRINT_MAX) sent.shown.push(m);
    seen.add(key);
  }
}

/** `guard.consumeAllow`: ends the check; whether the gateway let the commit through, or why it could not say. */
async function endCheck(
  c: Pick<IPCClient, "call">,
  repoGitDir: string,
  checkId: string,
): Promise<"allowed" | "blocked" | "rebuilding"> {
  const consumed: unknown = await c.call("guard.consumeAllow", { repoGitDir, checkId });
  if (!isRecord(consumed) || typeof consumed["allowed"] !== "boolean") {
    throw new GuardCheckError("the gateway sent an unexpected reply");
  }
  if (consumed["allowed"]) return "allowed";
  return consumed["blocked"] === "rebuilding" ? "rebuilding" : "blocked";
}

/** Prints each shown match, how many more there are, and the `lines` that end the report. */
function reportMatches(io: StagedIo, sent: SentCheck, lines: readonly string[]): void {
  for (const m of sent.shown) {
    io.err(
      `${printable(m.file)}:${String(m.line)} ${printable(m.kind)} from ${printable(m.service)} record ${printable(m.itemId)}\n`,
    );
  }
  if (sent.total > sent.shown.length) {
    io.err(`... and ${String(sent.total - sent.shown.length)} more\n`);
  }
  io.err(`${lines.join("\n")}\n`);
}

type Blocked = Extract<Awaited<ReturnType<typeof sendChunks>>, { blocked: unknown }>;

/** Why the check itself was refused: a planted decoy, by place only, or an index being rebuilt. */
function reportBlocked(io: StagedIo, sent: Blocked): void {
  if (sent.blocked !== "honeytoken") {
    io.err(`${REBUILDING_LINE}\n`);
    return;
  }
  for (const p of sent.honeytokens) io.err(`${printable(p.file)}:${String(p.line)}\n`);
  io.err(`${HONEYTOKEN_LINE}\n`);
}

/**
 * Checks the added lines on a connection; returns the exit code. With `commit` (what the hook runs, ruling
 * R14) the check is always ended with ONE `guard.consumeAllow` (ruling R13): the gateway lets a clean check
 * through without spending anything, and spends the allowance only on a match it covers. Without `commit` it
 * is a dry run: the matches are reported, but the check is never ended and no allowance is spent. Throws on an
 * RPC error or an unexpected reply; the caller blocks.
 */
export async function checkStagedWithClient(
  c: Pick<IPCClient, "call">,
  repoGitDir: string,
  added: readonly StagedLine[],
  io: StagedIo,
  commit: boolean,
): Promise<number> {
  await declareCliClientKind(c);
  const sent = await sendChunks(c, repoGitDir, added);
  if ("blocked" in sent) {
    reportBlocked(io, sent);
    return 1;
  }
  if (sent.checkId === undefined) return 0;
  if (!commit) {
    if (sent.total === 0) return 0;
    reportMatches(io, sent, [DRY_RUN_LINE]);
    return 1;
  }
  const end = await endCheck(c, repoGitDir, sent.checkId);
  if (end === "rebuilding") {
    io.err(`${REBUILDING_LINE}\n`);
    return 1;
  }
  if (end === "allowed" && sent.total === 0) return 0;
  if (end === "allowed") {
    io.err(
      `nimbus guard: the owner's allowance let this commit through (${String(sent.total)} match${sent.total === 1 ? "" : "es"}); it is now used up.\n`,
    );
    return 0;
  }
  reportMatches(io, sent, [BLOCKED_LINE, NEW_MATCH_NOTE]);
  return 1;
}

/**
 * A value from the index as one safe terminal line: C0 and C1 control characters (escape sequences,
 * newlines) become `?`, so a record written by an outside customer cannot drive the owner's terminal.
 */
export const printable = (s: string): string =>
  Array.from(s, (ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return c < 0x20 || (c >= 0x7f && c <= 0x9f) ? "?" : ch;
  }).join("");

export type GuardAllowReply =
  | { approved: true; expiresAt: number; recordCount: number }
  | { approved: false; reason: string };

function allowReplyOf(v: unknown): GuardAllowReply | undefined {
  if (!isRecord(v)) return undefined;
  const { approved, expiresAt, recordCount, reason } = v;
  if (approved === true) {
    return typeof expiresAt === "number" &&
      Number.isFinite(expiresAt) &&
      typeof recordCount === "number" &&
      Number.isSafeInteger(recordCount) &&
      recordCount > 0
      ? { approved, expiresAt, recordCount }
      : undefined;
  }
  return approved === false && typeof reason === "string" && reason !== ""
    ? { approved, reason: printable(reason) }
    : undefined;
}

/** `guard.allowCommit` on a human-consent connection; returns the exit code. */
export async function allowWithClient(
  c: Pick<IPCClient, "call">,
  repoGitDir: string,
  io: StagedIo,
): Promise<number> {
  await declareCliClientKind(c);
  let reply: unknown;
  try {
    reply = await c.call("guard.allowCommit", { repoGitDir });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.startsWith("ERR_GUARD_NOTHING_TO_ALLOW")) throw e;
    io.err(
      "nimbus guard: no blocked commit of this repository to allow (none since the gateway started). Run git commit first; when it is blocked, run nimbus guard allow.\n",
    );
    return 1;
  }
  const out = allowReplyOf(reply);
  if (out === undefined) {
    io.err("nimbus guard: the gateway sent an unexpected reply; nothing is known to be allowed\n");
    return 1;
  }
  if (out.approved) {
    io.out(
      `Allowed the next commit of this repository for ${String(out.recordCount)} record${out.recordCount === 1 ? "" : "s"}, until ${new Date(out.expiresAt).toLocaleString()}. Only those records are covered: a commit with a new match is blocked again and needs a new allow.\n`,
    );
    return 0;
  }
  if (out.reason === "not_a_person") {
    io.err(
      "nimbus: only a person at a terminal can allow a commit, and this answer did not come from one; nothing was allowed\n",
    );
  } else if (out.reason === "declined" || out.reason === "no_answer") {
    io.err(ownerNoLine(out.reason, "allow declined; nothing was allowed"));
  } else {
    io.err(`nimbus guard: not allowed: ${out.reason}. Nothing was allowed.\n`);
  }
  return OWNER_NOT_APPROVED_EXIT;
}

/**
 * `guard.show`: the record's service, type and title (an owner read; the CLI is not masked). The caller
 * (`runGuardWithClient`) has declared the connection's kind.
 */
export async function showWithClient(
  c: Pick<IPCClient, "call">,
  itemId: string,
  io: StagedIo,
): Promise<number> {
  try {
    const r: unknown = await c.call("guard.show", { itemId });
    if (!isRecord(r) || [r["service"], r["type"], r["title"]].some((v) => typeof v !== "string")) {
      io.err("nimbus guard: the gateway sent an unexpected reply\n");
      return 1;
    }
    const field = (k: string): string => printable(String(r[k]));
    io.out(
      `${printable(itemId)}\n  service: ${field("service")}\n  type: ${field("type")}\n  title: ${field("title")}\n`,
    );
    return 0;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.startsWith("ERR_GUARD_UNKNOWN_ITEM")) throw e;
    io.err(`nimbus guard: no item ${printable(itemId)} in the index\n`);
    return 1;
  }
}

/** How `guard.ts` connects: `withGatewayIpc` in production, a fake in tests. */
export type GuardWithIpc = <T>(
  fn: (c: IPCClient) => Promise<T>,
  opts: WithGatewayIpcOptions,
) => Promise<T>;

export interface StagedCommandDeps {
  readonly run: RunTool;
  readonly withIpc: GuardWithIpc;
  readonly io: StagedIo;
  /** `nimbus start`, or the demo root's start command. */
  readonly startCommand: string;
}

/**
 * `nimbus guard check-staged [--commit]`: what the hook runs (with `--commit`). Nothing added (a deletion-only or empty commit) passes
 * without the gateway. Otherwise every failure blocks: a git error, no gateway, an RPC error or an unexpected
 * reply.
 */
export async function runCheckStaged(
  repo: string,
  deps: StagedCommandDeps,
  commit: boolean,
): Promise<number> {
  const { io } = deps;
  const read = await readStagedAdditions(deps.run, repo);
  if (!read.ok) {
    io.err(`nimbus guard: ${read.message}\n${CHECK_FAILED_LINE}\n`);
    return 1;
  }
  if (read.added.length === 0) return 0;
  let connected = false;
  try {
    return await deps.withIpc((c) => {
      connected = true;
      return checkStagedWithClient(c, read.repoGitDir, read.added, io, commit);
    }, {});
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (connected) io.err(`nimbus guard: ${msg}\n${CHECK_FAILED_LINE}\n`);
    else {
      // No state file (`GatewayNotRunningError`) or one a crashed gateway left behind (the connect fails).
      if (!(e instanceof GatewayNotRunningError)) io.err(`nimbus guard: ${msg}\n`);
      io.err(`${gatewayDownLine(deps.startCommand)}\n`);
    }
    return 1;
  }
}

/**
 * `nimbus guard allow`: asks the owner, at this terminal, to allow the records of the repository's latest
 * blocked commit (the caller has checked for a terminal). `opts` is the human-consent connection.
 */
export async function runAllow(
  repo: string,
  deps: StagedCommandDeps,
  opts: WithGatewayIpcOptions,
): Promise<number> {
  const where = await repoGitDirOf(deps.run, repo);
  if (!where.ok) {
    deps.io.err(`nimbus guard: ${where.message}\n`);
    return 1;
  }
  return deps.withIpc((c) => allowWithClient(c, where.dir, deps.io), opts);
}
