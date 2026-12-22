import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type ReadToolHead, type RunTool, readGitHead } from "../lib/run-git.ts";

/**
 * What `nimbus guard check-staged` reads and how it is cut into calls (Phase 12 Wave 5, the customer-data
 * guard, slice 3): the staged ADDED lines from `git diff --cached`, and the chunks sent to the gateway's
 * `guard.checkStaged`. Anything git prints that this cannot read is an error, and the caller blocks.
 */

export interface StagedLine {
  file: string;
  line: number;
  text: string;
}

/** The gateway's per-call limits (`GUARD_STAGED_MAX_LINES`, `GUARD_STAGED_MAX_BYTES` in `guard-commit-rpc.ts`). */
export const STAGED_MAX_LINES = 5000;
export const STAGED_MAX_BYTES = 262_144;
/** A line whose serialized text is longer than this is sent as several pieces with one line number. */
export const PIECE_BYTES = 32_768;
/**
 * Consecutive pieces of one line share this many characters (ruling R10): more than any email, phone or
 * name and any 8-word run of ordinary words. A run longer than this can cross a cut unseen (a stated bound).
 */
export const PIECE_OVERLAP_CHARS = 1024;
/** At most this many trailing lines of a run cut by a chunk boundary are sent again at the start of the next. */
const RUN_OVERLAP_LINES = 8;
const RUN_OVERLAP_BYTES = 16_384;
/** How much of a staged blob git itself reads to call a file binary (a NUL byte in it); so does the check. */
export const BINARY_PROBE_BYTES = 8000;

/**
 * The diff the check reads: staged changes, no context, no colour, no external diff or textconv driver,
 * fixed prefixes, the whole repository. `--text` (ruling R9): a `-diff` or `binary` attribute cannot hide
 * text; a file whose added text holds a NUL byte is skipped as binary instead. A real binary (a NUL byte in
 * the first `BINARY_PROBE_BYTES` of its staged blob) is left out of the `--text` diff altogether, so a large
 * staged asset is never read whole.
 */
const DIFF_ARGS = [
  "-c",
  "core.quotePath=false",
  "diff",
  "--cached",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-relative",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

export class DiffReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiffReadError";
  }
}

const C_ESCAPES: Record<string, number> = {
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

/** Undo git's C-style quoting of a path (`"b/a\tb"`, octal bytes for anything else); `undefined` if malformed. */
function unquotePath(s: string): string | undefined {
  if (!s.startsWith('"')) return s;
  if (s.length < 2 || !s.endsWith('"')) return undefined;
  const bytes: number[] = [];
  const body = s.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const ch = String.fromCodePoint(body.codePointAt(i) ?? 0);
    if (ch === '"') return undefined;
    if (ch !== "\\") {
      bytes.push(...new TextEncoder().encode(ch));
      i += ch.length - 1; // a character above U+FFFF is two code units
      continue;
    }
    const oct = /^[0-7]{3}/.exec(body.slice(i + 1));
    const simple = C_ESCAPES[body[i + 1] ?? ""];
    if (oct !== null) {
      bytes.push(Number.parseInt(oct[0], 8));
      i += 3;
    } else if (simple !== undefined) {
      bytes.push(simple);
      i += 1;
    } else return undefined;
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/**
 * The path of a `+++ ` header: `undefined` for `/dev/null` (a deleted file). git appends a TAB to the header
 * when the name holds a space; that is dropped first. A header that cannot be read throws: silently dropping
 * a file's lines would let them through.
 */
function headerPath(rest: string): string | undefined {
  if (rest === "/dev/null") return undefined;
  const raw = rest.endsWith("\t") ? rest.slice(0, -1) : rest;
  const p = unquotePath(raw);
  if (p === undefined || !p.startsWith("b/") || p.length === 2) {
    throw new DiffReadError(`cannot read the diff header +++ ${JSON.stringify(rest)}`);
  }
  return p.slice(2);
}

const HUNK_RE = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Where `parseAddedLines` is: the file, the hunk's lines still to come, the next new line number. */
interface DiffCursor {
  file: string | undefined;
  oldLeft: number;
  newLeft: number;
  next: number;
  readonly out: StagedLine[];
  /** Files whose added text holds a NUL byte. */
  readonly binary: Set<string>;
}

const inHunk = (cur: DiffCursor): boolean => cur.oldLeft > 0 || cur.newLeft > 0;

/** The counts of a `@@ -a,b +c,d @@` header (a missing count is 1), or `undefined` for any other line. */
function hunkCounts(l: string): { oldCount: number; start: number; newCount: number } | undefined {
  const h = HUNK_RE.exec(l);
  if (h === null) return undefined;
  return { oldCount: Number(h[1] ?? "1"), start: Number(h[2]), newCount: Number(h[3] ?? "1") };
}

/** A line between hunks: a new file (`diff --git`), its name (`+++ `) or a hunk header. */
function readHeaderLine(cur: DiffCursor, l: string): void {
  if (l.startsWith("diff --git ")) cur.file = undefined;
  else if (l.startsWith("+++ ")) cur.file = headerPath(l.slice(4));
  else {
    const h = hunkCounts(l);
    if (h === undefined) return;
    cur.oldLeft = h.oldCount;
    cur.next = h.start;
    cur.newLeft = h.newCount;
  }
}

/** Keeps one added line of `file`; a NUL byte in it marks the file binary. */
function keepAdded(cur: DiffCursor, file: string, text: string): void {
  if (text.includes("\0")) cur.binary.add(file);
  cur.out.push({ file, line: cur.next, text });
}

/** A line inside a hunk, counted against the header (`\ No newline at end of file` counts as nothing). */
function readHunkLine(cur: DiffCursor, l: string): void {
  if (l.startsWith("+") && cur.newLeft > 0) {
    if (cur.file !== undefined) keepAdded(cur, cur.file, l.slice(1));
    cur.next += 1;
    cur.newLeft -= 1;
  } else if (l.startsWith("-")) cur.oldLeft -= 1;
  else if (l.startsWith(" ")) {
    cur.next += 1;
    cur.oldLeft -= 1;
    cur.newLeft -= 1;
  }
}

/**
 * The added lines of a `git diff -U0` (file, new line number, text). Hunk lines are counted from the `@@`
 * header, so an added line that itself starts with `++` is still read as content; a deleted file
 * (`+++ /dev/null`) adds nothing. A file whose added text holds a NUL byte is binary and adds nothing.
 */
export function parseAddedLines(diff: string): StagedLine[] {
  const cur: DiffCursor = {
    file: undefined,
    oldLeft: 0,
    newLeft: 0,
    next: 0,
    out: [],
    binary: new Set(),
  };
  for (const raw of diff.split("\n")) {
    const l = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (inHunk(cur)) readHunkLine(cur, l);
    else readHeaderLine(cur, l);
  }
  return cur.binary.size === 0 ? cur.out : cur.out.filter((l) => !cur.binary.has(l.file));
}

/** The control characters `JSON.stringify` writes as a two-byte escape (`\b \t \n \f \r`). */
const SHORT_ESCAPES: ReadonlySet<number> = new Set([8, 9, 10, 12, 13]);

/** The UTF-8 bytes `JSON.stringify` writes for one code point (without quotes). */
function escapedBytes(ch: string): number {
  const c = ch.codePointAt(0) ?? 0;
  if (c === 0x22 || c === 0x5c) return 2;
  if (c < 0x20) return SHORT_ESCAPES.has(c) ? 2 : 6;
  if (c < 0x80) return 1;
  if (c < 0x800) return 2;
  if (c >= 0xd800 && c <= 0xdfff) return 6; // a lone surrogate is written as \udxxx
  return c > 0xffff ? 4 : 3;
}

const serialized = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), "utf8");

/** What one entry adds to a call: itself and its comma. */
const entrySize = (l: StagedLine): number => serialized(l) + 1;

/**
 * `text` cut into pieces of at most `max` serialized bytes, never inside a character; each piece after the
 * first starts `overlap` characters before the previous one ended (ruling R10).
 */
export function piecesOf(text: string, max = PIECE_BYTES, overlap = PIECE_OVERLAP_CHARS): string[] {
  if (serialized(text) - 2 <= max) return [text];
  const chars = Array.from(text);
  const pieces: string[] = [];
  let start = 0;
  for (;;) {
    let end = start;
    let bytes = 0;
    while (end < chars.length) {
      const n = escapedBytes(chars[end] ?? "");
      if (bytes + n > max && end > start) break;
      bytes += n;
      end += 1;
    }
    pieces.push(chars.slice(start, end).join(""));
    if (end >= chars.length) return pieces;
    start = Math.max(start + 1, end - overlap);
  }
}

const continues = (a: StagedLine, b: StagedLine): boolean =>
  a.file === b.file && (b.line === a.line || b.line === a.line + 1);

/** The index of the last place in `cur` where a run of consecutive lines of one file starts, or 0. */
function lastBoundary(cur: readonly StagedLine[]): number {
  for (let k = cur.length - 1; k > 0; k--) {
    const a = cur[k - 1];
    const b = cur[k];
    if (a !== undefined && b !== undefined && !continues(a, b)) return k;
  }
  return 0;
}

/** The chunks cut so far and the one being filled, with each entry's serialized size. */
interface ChunkState {
  readonly chunks: StagedLine[][];
  cur: StagedLine[];
  sizes: number[];
  bytes: number;
}

interface ChunkLimits {
  readonly maxLines: number;
  readonly maxBytes: number;
}

function restart(s: ChunkState, entries: StagedLine[], sizes: number[]): void {
  s.cur = entries;
  s.sizes = sizes;
  s.bytes = sizes.reduce((n, b) => n + b, 0);
}

/** True when the chunk being filled must be cut before an entry of `size` bytes is added. */
const isFull = (s: ChunkState, size: number, lim: ChunkLimits): boolean =>
  s.cur.length > 0 && (s.cur.length >= lim.maxLines || s.bytes + size > lim.maxBytes);

/** An entry with only the last `PIECE_OVERLAP_CHARS` characters of its text (the overlap of ruling R10). */
const endOf = (l: StagedLine): StagedLine => ({
  ...l,
  text: Array.from(l.text).slice(-PIECE_OVERLAP_CHARS).join(""),
});

/**
 * What the next chunk starts with when a run that alone fills a chunk is cut before `e`: its last few lines (at
 * most `RUN_OVERLAP_LINES` and `RUN_OVERLAP_BYTES`, then the end of the line that did not fit) when `e`
 * continues it, else nothing. The tail is sent again only when it and `e` fit one call.
 */
function overlapTail(s: ChunkState, e: StagedLine, size: number, lim: ChunkLimits): StagedLine[] {
  const last = s.cur.at(-1);
  if (last === undefined || !continues(last, e)) return [];
  let t = s.cur.length;
  let tailBytes = 0;
  while (
    t > 0 &&
    s.cur.length - t < RUN_OVERLAP_LINES &&
    tailBytes + (s.sizes[t - 1] ?? 0) <= RUN_OVERLAP_BYTES
  ) {
    t -= 1;
    tailBytes += s.sizes[t] ?? 0;
  }
  const tail = s.cur.slice(t);
  const tooLong = s.cur[t - 1];
  if (tooLong !== undefined && tail.length < RUN_OVERLAP_LINES) {
    const end = endOf(tooLong);
    tail.unshift(end);
    tailBytes += entrySize(end);
  }
  return tailBytes + size > lim.maxBytes || tail.length + 1 > lim.maxLines ? [] : tail;
}

/**
 * Cuts one chunk off `s.cur` before `e`: at the last place a run starts when there is one (true: the rest may
 * still be too full), else the whole of it, keeping the overlap tail (false: done).
 */
function cutChunk(s: ChunkState, e: StagedLine, size: number, lim: ChunkLimits): boolean {
  const k = lastBoundary(s.cur);
  s.chunks.push(s.cur.slice(0, k === 0 ? s.cur.length : k));
  if (k > 0) {
    restart(s, s.cur.slice(k), s.sizes.slice(k));
    return true;
  }
  const tail = overlapTail(s, e, size, lim);
  restart(s, tail, tail.map(entrySize));
  return false;
}

/**
 * The added lines in calls of at most `maxLines` entries and `maxBytes` serialized bytes of `added` (ruling
 * R11: the file path, the text and the JSON around them, as sent). A chunk is cut where a file or a run of
 * consecutive lines ends when it has one; a run that alone fills a chunk is cut and its last few lines are
 * sent again at the start of the next, so a value wrapped over the cut is still seen whole.
 */
export function chunkAdded(
  lines: readonly StagedLine[],
  opts: { maxLines?: number; maxBytes?: number } = {},
): StagedLine[][] {
  const lim: ChunkLimits = {
    maxLines: opts.maxLines ?? STAGED_MAX_LINES,
    maxBytes: opts.maxBytes ?? STAGED_MAX_BYTES - 8192,
  };
  const s: ChunkState = { chunks: [], cur: [], sizes: [], bytes: 0 };
  for (const l of lines) {
    for (const text of piecesOf(l.text, Math.min(PIECE_BYTES, lim.maxBytes / 2))) {
      const e = { file: l.file, line: l.line, text };
      const size = entrySize(e);
      let cut = isFull(s, size, lim);
      while (cut) cut = cutChunk(s, e, size, lim) && isFull(s, size, lim);
      s.cur.push(e);
      s.sizes.push(size);
      s.bytes += size;
    }
  }
  if (s.cur.length > 0) s.chunks.push(s.cur);
  return s.chunks;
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

/** Whether each staged path is a real binary (a NUL byte in its blob's first bytes), asked once per path. */
type BinaryCache = Map<string, Promise<boolean>>;

/**
 * True when the first `BINARY_PROBE_BYTES` of `path`'s staged blob hold a NUL byte. Stage 0 is named, so a
 * file called `1:x` is not read as stage 1 of `x`.
 */
async function isStagedBinary(head: ReadToolHead, repo: string, path: string): Promise<boolean> {
  const bytes = await head(
    ["-C", repo, "cat-file", "blob", `:0:${path}`],
    { cwd: repo },
    BINARY_PROBE_BYTES,
  );
  return bytes?.includes(0) === true;
}

/**
 * `:(top,exclude,literal)<path>` for each file git calls binary (`-` counts in `--numstat`) whose staged blob
 * truly is (the first `BINARY_PROBE_BYTES` hold a NUL byte). A text file git calls binary only by an attribute
 * stays in, and so does one whose blob cannot be read (the diff then reads it, as before).
 */
async function binaryExclusions(
  run: RunTool,
  head: ReadToolHead,
  repo: string,
  against: string[],
  cache: BinaryCache,
): Promise<string[]> {
  const r = await git(run, repo, [...DIFF_ARGS, "--numstat", "-z", "--no-renames", ...against]);
  if (r.code !== 0) throw new DiffReadError(`git diff failed: ${r.stderr.trim()}`);
  const flagged = r.stdout
    .split("\0")
    .filter((rec) => rec.startsWith("-\t-\t"))
    .map((rec) => rec.slice(4));
  const out: string[] = [];
  for (const path of flagged) {
    let binary = cache.get(path);
    if (binary === undefined) {
      binary = isStagedBinary(head, repo, path);
      cache.set(path, binary);
    }
    if (await binary) out.push(`:(top,exclude,literal)${path}`);
  }
  return out;
}

/**
 * The added lines of one staged diff (`against` a commit, or HEAD by default), with every file name checked
 * against git's NUL-separated name list, so a header read wrongly blocks instead of hiding a file. Real
 * binaries are left out of the `--text` diff (m3), so it never holds a large staged asset in memory.
 */
async function addedAgainst(
  run: RunTool,
  head: ReadToolHead,
  repo: string,
  against: string[],
  cache: BinaryCache,
): Promise<StagedLine[]> {
  const exclude = await binaryExclusions(run, head, repo, against, cache);
  const pathspec = exclude.length === 0 ? [] : ["--", ...exclude];
  // `--irreversible-delete`: a deleted file adds nothing, so its old text (a binary renamed away) is never read.
  const r = await git(run, repo, [
    ...DIFF_ARGS,
    "-U0",
    "--text",
    "--irreversible-delete",
    ...against,
    ...pathspec,
  ]);
  if (r.code !== 0) throw new DiffReadError(`git diff failed: ${r.stderr.trim()}`);
  const names = await git(run, repo, [...DIFF_ARGS, "--name-only", "-z", ...against]);
  if (names.code !== 0) throw new DiffReadError(`git diff failed: ${names.stderr.trim()}`);
  const known = new Set(names.stdout.split("\0").filter((n) => n !== ""));
  const lines = parseAddedLines(r.stdout);
  for (const l of lines) {
    if (!known.has(l.file)) {
      throw new DiffReadError(`the diff names a file git does not list: ${JSON.stringify(l.file)}`);
    }
  }
  return lines;
}

/**
 * The staged added lines. During a merge (`MERGE_HEAD`), only lines added relative to EVERY parent count
 * (ruling Q9(e)): the other branch's own history is not flagged, but a conflict resolution is.
 */
export async function readStagedAdditions(
  run: RunTool,
  repo: string,
  head: ReadToolHead = readGitHead,
): Promise<StagedRead> {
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
  const cache: BinaryCache = new Map();
  try {
    for (const against of diffs) {
      const lines = await addedAgainst(run, head, repo, against, cache);
      if (added === undefined) added = lines;
      else {
        const keep = new Set(lines.map(keyOf));
        added = added.filter((l) => keep.has(keyOf(l)));
      }
    }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
  return { ok: true, repoGitDir: where.dir, added: added ?? [] };
}
