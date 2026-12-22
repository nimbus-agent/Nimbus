// The `git` reads of a root: its commit log and a file's blame.

import { extensionProcessEnv } from "../../extensions/spawn-env.ts";
import { type BlameRow, parseBlamePorcelain } from "../../security/blame-store.ts";
import type { SyncContext } from "../../sync/types.ts";

export async function gitLogRecords(
  root: string,
  maxCount: number,
  spawn: SpawnFn = Bun.spawn,
): Promise<
  { sha: string; ct: number; subject: string; authorEmail: string; authorName: string }[]
> {
  const args = [
    "git",
    "-C",
    root,
    "log",
    `--max-count=${String(maxCount)}`,
    "-z",
    "--pretty=format:%H%x00%ct%x00%s%x00%ae%x00%an",
  ];
  const proc = spawn(args, {
    env: extensionProcessEnv({}),
    stdout: "pipe",
    stderr: "pipe",
    // The detached Gateway has no console of its own, so an unhidden child gets a visible
    // window on Windows. See `gitBlameLinePorcelain` below for why that adds up here.
    windowsHide: true,
  });
  const code = await proc.exited;
  const out = await new Response(proc.stdout).text();
  if (code !== 0) {
    return [];
  }
  // Keep empty fields in place (an empty author email must not shift later fields); only the
  // trailing empty chunk left by a final terminator is dropped.
  const chunks = out.split("\0");
  if (chunks.at(-1) === "") {
    chunks.pop();
  }
  const outList: {
    sha: string;
    ct: number;
    subject: string;
    authorEmail: string;
    authorName: string;
  }[] = [];
  for (let i = 0; i + 4 < chunks.length; i += 5) {
    const sha = chunks[i] ?? "";
    const ctRaw = chunks[i + 1] ?? "0";
    const subject = chunks[i + 2] ?? "";
    const authorEmail = chunks[i + 3] ?? "";
    const authorName = chunks[i + 4] ?? "";
    if (sha.length !== 40) {
      continue;
    }
    const ct = Number.parseInt(ctRaw, 10);
    outList.push({
      sha,
      ct: Number.isFinite(ct) ? ct * 1000 : Date.now(),
      subject,
      authorEmail,
      authorName,
    });
  }
  return outList;
}

// Blame the indexed excerpt ranges so a security-scan finding can be attributed
// to the commit that introduced the line. Git-only; bounded by MAX_BLAME_LINES.
export async function blameIndexedExcerptRanges(
  ctx: SyncContext,
  root: string,
  relNorm: string,
  blameRanges: readonly BlameRange[],
): Promise<void> {
  const merged = mergeRanges(blameRanges);
  const covered = merged.reduce((n, r) => n + (r.to - r.from + 1), 0);
  if (covered <= MAX_BLAME_LINES) {
    const rows = await gitBlameLinePorcelain(root, relNorm, merged);
    if (rows.length > 0) ctx.upsertBlameLines(root, relNorm, rows);
  }
}

const BLAME_TIMEOUT_MS = 20_000;
const MAX_BLAME_LINES = 5000;
// Windows CreateProcess caps the command line at 32_767 chars; each "-L a,b" pair
// is ~20 chars. Past this many disjoint ranges, fall back to one full-file blame
// instead of emitting hundreds of -L args. Coalescing usually keeps us far under it.
const MAX_BLAME_RANGES = 64;

export type BlameRange = { from: number; to: number };
type SpawnFn = typeof Bun.spawn;

/** Sort by start and coalesce overlapping/adjacent ranges. */
export function mergeRanges(ranges: readonly BlameRange[]): BlameRange[] {
  const sorted = [...ranges].filter((r) => r.to >= r.from).sort((a, b) => a.from - b.from);
  const out: BlameRange[] = [];
  for (const r of sorted) {
    const last = out.at(-1);
    if (last !== undefined && r.from <= last.to + 1) {
      if (r.to > last.to) last.to = r.to;
    } else {
      out.push({ from: r.from, to: r.to });
    }
  }
  return out;
}

/**
 * Blame the given line ranges of one file. Coalesces ranges and, past
 * MAX_BLAME_RANGES disjoint ranges, falls back to one full-file blame so the arg
 * list never approaches the Windows CreateProcess command-line limit. A non-zero
 * exit, spawn failure, or the BLAME_TIMEOUT_MS abort yields no rows (no blame).
 */
export async function gitBlameLinePorcelain(
  root: string,
  relFile: string,
  ranges: readonly BlameRange[],
  spawn: SpawnFn = Bun.spawn,
): Promise<BlameRow[]> {
  if (ranges.length === 0) return [];
  const merged = mergeRanges(ranges);
  const lArgs =
    merged.length > MAX_BLAME_RANGES
      ? []
      : merged.flatMap((r) => ["-L", `${String(r.from)},${String(r.to)}`]);
  const args = ["git", "-C", root, "blame", "--line-porcelain", ...lArgs, "--", relFile];
  try {
    const proc = spawn(args, {
      env: extensionProcessEnv({}),
      stdout: "pipe",
      stderr: "pipe",
      // `syncFilesystemCodeSymbolsForRoot` calls this once per indexed file, up to 120 per root,
      // on EVERY tick — there is no cursor gate. Unhidden, that is ~120 console windows flashing
      // every 10 minutes for as long as the Gateway runs.
      windowsHide: true,
      signal: AbortSignal.timeout(BLAME_TIMEOUT_MS),
    });
    const code = await proc.exited;
    if (code !== 0) return [];
    const out = await new Response(proc.stdout).text();
    return parseBlamePorcelain(out);
  } catch {
    return []; // AbortError (timeout) or spawn failure → no blame for this file
  }
}
