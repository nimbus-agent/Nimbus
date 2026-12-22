import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { IPCClient } from "../ipc-client/index.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { OWNER_NOT_APPROVED_EXIT, ownerNoLine } from "../lib/owner-terminal.ts";
import type { RunTool } from "../lib/run-git.ts";
import { GatewayNotRunningError, type WithGatewayIpcOptions } from "../lib/with-gateway-ipc.ts";

/**
 * `nimbus guard check-staged`, `nimbus guard allow` and `nimbus guard show <item-id>` (Phase 12 Wave 5, the
 * customer-data guard, slice 3). `check-staged` is what the pre-commit hook runs: it reads the staged ADDED
 * lines, sends them to the gateway's `guard.checkStaged` in chunks under one gateway-minted `checkId`, and
 * blocks the commit (exit 1) when any line holds customer data the guard knows, unless the owner allowed
 * exactly those records (`guard.consumeAllow`, called once and only when something matched). Any error, an
 * unexpected reply or a guard that is rebuilding also blocks: the check fails closed.
 */

export interface StagedLine {
  file: string;
  line: number;
  text: string;
}

/** The gateway's per-call limits (`GUARD_STAGED_MAX_LINES`, `GUARD_STAGED_MAX_BYTES` in `guard-commit-rpc.ts`). */
export const STAGED_MAX_LINES = 5000;
export const STAGED_MAX_BYTES = 262_144;
/** A line longer than this is sent as several entries with the same line number. */
const PIECE_BYTES = 65_536;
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
export const CHECK_FAILED_LINE =
  "Blocked: the customer-data check could not finish. Try again, or skip this check with git commit --no-verify";

/** The diff the check reads: staged changes, no context, no colour, no external diff or textconv driver. */
const DIFF_ARGS = [
  "-c",
  "core.quotePath=false",
  "diff",
  "--cached",
  "-U0",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

/** Undo git's C-style quoting of a path (`"b/a\tb"`, octal bytes for anything else unusual). */
function unquotePath(s: string): string {
  if (!s.startsWith('"') || !s.endsWith('"')) return s;
  const bytes: number[] = [];
  const body = s.slice(1, -1);
  const simple: Record<string, number> = {
    n: 10,
    t: 9,
    r: 13,
    '"': 34,
    "\\": 92,
    a: 7,
    b: 8,
    f: 12,
    v: 11,
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] ?? "";
    if (ch !== "\\") {
      bytes.push(...new TextEncoder().encode(ch));
      continue;
    }
    const oct = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (oct !== null) {
      bytes.push(Number.parseInt(oct[0], 8));
      i += 3;
    } else {
      const next = body[i + 1] ?? "";
      bytes.push(simple[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

const HUNK_RE = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * The added lines of a `git diff -U0` (file, new line number, text). Hunk lines are counted from the `@@`
 * header, so an added line that itself starts with `++` is still read as content; a binary file has no hunk
 * and adds nothing; a deleted file (`+++ /dev/null`) adds nothing.
 */
export function parseAddedLines(diff: string): StagedLine[] {
  const out: StagedLine[] = [];
  let file: string | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  let next = 0;
  for (const raw of diff.split("\n")) {
    const l = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (oldLeft > 0 || newLeft > 0) {
      if (l.startsWith("+") && newLeft > 0) {
        if (file !== undefined) out.push({ file, line: next, text: l.slice(1) });
        next += 1;
        newLeft -= 1;
      } else if (l.startsWith("-")) oldLeft -= 1;
      else if (l.startsWith(" ")) {
        next += 1;
        oldLeft -= 1;
        newLeft -= 1;
      }
      continue; // `\ No newline at end of file`
    }
    if (l.startsWith("diff --git ")) file = undefined;
    else if (l.startsWith("+++ ")) {
      const p = unquotePath(l.slice(4));
      file = p.startsWith("b/") ? p.slice(2) : undefined;
    } else {
      const h = HUNK_RE.exec(l);
      if (h !== null) {
        oldLeft = h[1] === undefined ? 1 : Number(h[1]);
        next = Number(h[2]);
        newLeft = h[3] === undefined ? 1 : Number(h[3]);
      }
    }
  }
  return out;
}

const byteLength = (s: string): number => new TextEncoder().encode(s).length;

/** `text` cut into pieces of at most `max` UTF-8 bytes, never inside a character. */
function piecesOf(text: string, max: number): string[] {
  if (byteLength(text) <= max) return [text];
  const pieces: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of text) {
    const n = byteLength(ch);
    if (bytes + n > max) {
      pieces.push(cur);
      cur = "";
      bytes = 0;
    }
    cur += ch;
    bytes += n;
  }
  if (cur !== "") pieces.push(cur);
  return pieces;
}

/** The added lines in calls of at most 5000 entries and 256 KiB of text, in order. */
export function chunkAdded(
  lines: readonly StagedLine[],
  maxLines = STAGED_MAX_LINES,
  maxBytes = STAGED_MAX_BYTES,
): StagedLine[][] {
  const chunks: StagedLine[][] = [];
  let cur: StagedLine[] = [];
  let bytes = 0;
  for (const l of lines) {
    for (const text of piecesOf(l.text, Math.min(PIECE_BYTES, maxBytes))) {
      const n = byteLength(text);
      if (cur.length > 0 && (cur.length >= maxLines || bytes + n > maxBytes)) {
        chunks.push(cur);
        cur = [];
        bytes = 0;
      }
      cur.push({ file: l.file, line: l.line, text });
      bytes += n;
    }
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

const keyOf = (l: StagedLine): string => `${l.file}\0${String(l.line)}\0${l.text}`;

export type StagedRead =
  | { ok: true; repoGitDir: string; added: StagedLine[] }
  | { ok: false; message: string };

async function git(run: RunTool, repo: string, args: string[]) {
  return run("git", ["-C", repo, ...args], { cwd: repo });
}

/** The repository's absolute git dir (what the gateway keys the check and the allowance by). */
export async function repoGitDirOf(
  run: RunTool,
  repo: string,
): Promise<{ ok: true; dir: string } | { ok: false; message: string }> {
  const r = await git(run, repo, ["rev-parse", "--absolute-git-dir"]);
  const dir = r.stdout.trim();
  return r.code === 0 && dir !== ""
    ? { ok: true, dir }
    : { ok: false, message: `not a git repository (${r.stderr.trim() || "git failed"})` };
}

/**
 * The staged added lines. During a merge (`MERGE_HEAD`), only lines added relative to EVERY parent count
 * (ruling Q9(e)): the other branch's own history is not flagged, but a conflict resolution is.
 */
export async function readStagedAdditions(run: RunTool, repo: string): Promise<StagedRead> {
  const where = await repoGitDirOf(run, repo);
  if (!where.ok) return where;
  const merge = await git(run, repo, ["rev-parse", "--git-path", "MERGE_HEAD"]);
  const mergePath = resolve(repo, merge.stdout.trim());
  const parents =
    merge.code === 0 && existsSync(mergePath)
      ? readFileSync(mergePath, "utf8")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((s) => /^[0-9a-f]{40,64}$/i.test(s))
      : [];
  const diffs = parents.length === 0 ? [[]] : [["HEAD"], ...parents.map((p) => [p])];
  let added: StagedLine[] | undefined;
  for (const against of diffs) {
    const r = await git(run, repo, [...DIFF_ARGS, ...against]);
    if (r.code !== 0) return { ok: false, message: `git diff failed: ${r.stderr.trim()}` };
    const lines = parseAddedLines(r.stdout);
    if (added === undefined) added = lines;
    else {
      const keep = new Set(lines.map(keyOf));
      added = added.filter((l) => keep.has(keyOf(l)));
    }
  }
  return { ok: true, repoGitDir: where.dir, added: added ?? [] };
}

interface Match {
  file: string;
  line: number;
  kind: string;
  service: string;
  itemId: string;
}

interface CheckReply {
  checkId: string;
  matches: Match[];
  total: number;
  blocked?: "rebuilding";
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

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
  const { matches, total, blocked } = v;
  if (blocked === "rebuilding") return { checkId: v["checkId"], matches: [], total: 0, blocked };
  if (blocked !== undefined || !Array.isArray(matches) || !matches.every(isMatch)) return undefined;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < matches.length) {
    return undefined;
  }
  return { checkId: v["checkId"], matches, total };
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

/**
 * Checks the added lines on a connection; returns the exit code. Each chunk goes to `guard.checkStaged`,
 * the first one starting the check, the rest naming its `checkId`. `guard.consumeAllow` is called once, and
 * only when a chunk matched, so a clean commit never spends an allowance. Throws on an RPC error or an
 * unexpected reply; the caller blocks.
 */
export async function checkStagedWithClient(
  c: Pick<IPCClient, "call">,
  repoGitDir: string,
  added: readonly StagedLine[],
  io: StagedIo,
): Promise<number> {
  await declareCliClientKind(c);
  let checkId: string | undefined;
  let total = 0;
  const shown: Match[] = [];
  for (const chunk of chunkAdded(added)) {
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
    if (reply.blocked === "rebuilding") {
      io.err(`${REBUILDING_LINE}\n`);
      return 1;
    }
    checkId = reply.checkId;
    total += reply.total;
    for (const m of reply.matches) if (shown.length < PRINT_MAX) shown.push(m);
  }
  if (total === 0 || checkId === undefined) return 0;
  const consumed: unknown = await c.call("guard.consumeAllow", { repoGitDir, checkId });
  if (!isRecord(consumed) || typeof consumed["allowed"] !== "boolean") {
    throw new GuardCheckError("the gateway sent an unexpected reply");
  }
  if (consumed["allowed"]) {
    io.err(
      `nimbus guard: the owner's allowance let this commit through (${String(total)} match${total === 1 ? "" : "es"}); it is now used up.\n`,
    );
    return 0;
  }
  for (const m of shown) {
    io.err(`${m.file}:${String(m.line)} ${m.kind} from ${m.service} record ${m.itemId}\n`);
  }
  if (total > shown.length) io.err(`... and ${String(total - shown.length)} more\n`);
  io.err(`${BLOCKED_LINE}\n${NEW_MATCH_NOTE}\n`);
  return 1;
}

export type GuardAllowReply =
  | { approved: true; expiresAt: number; recordCount: number }
  | { approved: false; reason: string };

/** `guard.allowCommit` on a human-consent connection; returns the exit code. */
export async function allowWithClient(
  c: Pick<IPCClient, "call">,
  repoGitDir: string,
  io: StagedIo,
): Promise<number> {
  await declareCliClientKind(c);
  let out: GuardAllowReply;
  try {
    out = await c.call<GuardAllowReply>("guard.allowCommit", { repoGitDir });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.startsWith("ERR_GUARD_NOTHING_TO_ALLOW")) throw e;
    io.err(
      "nimbus guard: no blocked commit of this repository to allow (none since the gateway started). Run git commit first; when it is blocked, run nimbus guard allow.\n",
    );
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
    const r = await c.call<{ service: string; title: string; type: string }>("guard.show", {
      itemId,
    });
    io.out(`${itemId}\n  service: ${r.service}\n  type: ${r.type}\n  title: ${r.title}\n`);
    return 0;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!msg.startsWith("ERR_GUARD_UNKNOWN_ITEM")) throw e;
    io.err(`nimbus guard: no item ${itemId} in the index\n`);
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
 * `nimbus guard check-staged`: what the hook runs. Nothing added (a deletion-only or empty commit) passes
 * without the gateway. Otherwise every failure blocks: a git error, no gateway, an RPC error or an unexpected
 * reply.
 */
export async function runCheckStaged(repo: string, deps: StagedCommandDeps): Promise<number> {
  const { io } = deps;
  const read = await readStagedAdditions(deps.run, repo);
  if (!read.ok) {
    io.err(`nimbus guard: ${read.message}\n${CHECK_FAILED_LINE}\n`);
    return 1;
  }
  if (read.added.length === 0) return 0;
  try {
    return await deps.withIpc((c) => checkStagedWithClient(c, read.repoGitDir, read.added, io), {});
  } catch (e) {
    if (e instanceof GatewayNotRunningError) io.err(`${gatewayDownLine(deps.startCommand)}\n`);
    else
      io.err(`nimbus guard: ${e instanceof Error ? e.message : String(e)}\n${CHECK_FAILED_LINE}\n`);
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
