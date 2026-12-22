import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { RunTool } from "../lib/run-git.ts";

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
 * name and any 8-word run, so no value crosses a cut unseen.
 */
export const PIECE_OVERLAP_CHARS = 1024;
/** At most this many trailing lines of a run cut by a chunk boundary are sent again at the start of the next. */
const RUN_OVERLAP_LINES = 8;
const RUN_OVERLAP_BYTES = 16_384;

/**
 * The diff the check reads: staged changes, no context, no colour, no external diff or textconv driver,
 * fixed prefixes, the whole repository. `--text` (ruling R9): a `-diff` or `binary` attribute cannot hide
 * text; a file whose added text holds a NUL byte is skipped as binary instead.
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
    const ch = body[i] ?? "";
    if (ch === '"') return undefined;
    if (ch !== "\\") {
      bytes.push(...new TextEncoder().encode(ch));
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

/**
 * The added lines of a `git diff -U0` (file, new line number, text). Hunk lines are counted from the `@@`
 * header, so an added line that itself starts with `++` is still read as content; a deleted file
 * (`+++ /dev/null`) adds nothing. A file whose added text holds a NUL byte is binary and adds nothing.
 */
export function parseAddedLines(diff: string): StagedLine[] {
  const out: StagedLine[] = [];
  const binary = new Set<string>();
  let file: string | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  let next = 0;
  for (const raw of diff.split("\n")) {
    const l = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (oldLeft > 0 || newLeft > 0) {
      if (l.startsWith("+") && newLeft > 0) {
        if (file !== undefined) {
          const text = l.slice(1);
          if (text.includes("\0")) binary.add(file);
          out.push({ file, line: next, text });
        }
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
    else if (l.startsWith("+++ ")) file = headerPath(l.slice(4));
    else {
      const h = HUNK_RE.exec(l);
      if (h !== null) {
        oldLeft = h[1] === undefined ? 1 : Number(h[1]);
        next = Number(h[2]);
        newLeft = h[3] === undefined ? 1 : Number(h[3]);
      }
    }
  }
  return binary.size === 0 ? out : out.filter((l) => !binary.has(l.file));
}

/** The UTF-8 bytes `JSON.stringify` writes for one code point (without quotes). */
function escapedBytes(ch: string): number {
  const c = ch.codePointAt(0) ?? 0;
  if (c === 0x22 || c === 0x5c) return 2;
  if (c < 0x20) return [8, 9, 10, 12, 13].includes(c) ? 2 : 6;
  if (c < 0x80) return 1;
  if (c < 0x800) return 2;
  if (c >= 0xd800 && c <= 0xdfff) return 6; // a lone surrogate is written as \udxxx
  return c > 0xffff ? 4 : 3;
}

const serialized = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), "utf8");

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
  const maxLines = opts.maxLines ?? STAGED_MAX_LINES;
  const maxBytes = opts.maxBytes ?? STAGED_MAX_BYTES - 8192;
  const chunks: StagedLine[][] = [];
  let cur: StagedLine[] = [];
  let sizes: number[] = [];
  let bytes = 0;
  const reset = (entries: StagedLine[], entrySizes: number[]) => {
    cur = entries;
    sizes = entrySizes;
    bytes = entrySizes.reduce((n, s) => n + s, 0);
  };
  for (const l of lines) {
    for (const text of piecesOf(l.text, Math.min(PIECE_BYTES, maxBytes / 2))) {
      const e = { file: l.file, line: l.line, text };
      const size = serialized(e) + 1;
      while (cur.length > 0 && (cur.length >= maxLines || bytes + size > maxBytes)) {
        const k = lastBoundary(cur);
        chunks.push(cur.slice(0, k === 0 ? cur.length : k));
        if (k > 0) {
          reset(cur.slice(k), sizes.slice(k));
          continue;
        }
        const last = cur.at(-1);
        let t = cur.length;
        let tailBytes = 0;
        if (last !== undefined && continues(last, e)) {
          while (
            t > 0 &&
            cur.length - t < RUN_OVERLAP_LINES &&
            tailBytes + (sizes[t - 1] ?? 0) <= RUN_OVERLAP_BYTES
          ) {
            t -= 1;
            tailBytes += sizes[t] ?? 0;
          }
        }
        // The tail is sent again only when it and this entry fit one call.
        if (tailBytes + size > maxBytes || cur.length - t + 1 > maxLines) t = cur.length;
        reset(cur.slice(t), sizes.slice(t));
        break;
      }
      cur.push(e);
      sizes.push(size);
      bytes += size;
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
 * The added lines of one staged diff (`against` a commit, or HEAD by default), with every file name checked
 * against git's NUL-separated name list, so a header read wrongly blocks instead of hiding a file.
 */
async function addedAgainst(run: RunTool, repo: string, against: string[]): Promise<StagedLine[]> {
  const r = await git(run, repo, [...DIFF_ARGS, "-U0", "--text", ...against]);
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
  try {
    for (const against of diffs) {
      const lines = await addedAgainst(run, repo, against);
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
