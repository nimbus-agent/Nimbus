import { readFileSync, statSync } from "node:fs";
import { relative } from "node:path";

import type { SyncContext } from "../sync/types.ts";
import {
  CODE_MAX_FILES_DEFAULT,
  type CodeWalkStatus,
  excerptWithStartLine,
  extractExportedSymbols,
  FILES_PER_YIELD,
  listCodeFiles,
} from "./filesystem-v2-code-files.ts";
import { type CodeSymbol, scanCodeSymbols, symbolExcerpt } from "./filesystem-v2-code-symbols.ts";
import type { NumberMap } from "./folder-counts.ts";

/**
 * The `code_symbol` pass of filesystem v2: each root's exported symbols, skipping a file whose
 * mtime is unchanged, and pruning what no longer exists. Moved out of `filesystem-v2-sync.ts`
 * (Phase 12, the `code_symbol` prune).
 *
 * The prune has two halves, both narrowed to one root's `sym:<rootKey>:` ids and matched on the
 * row's metadata `file` (never on a bare id prefix, which a file named `a.ts:b.ts` would also
 * match):
 * - a file this run READ keeps exactly the symbols it exports now, so a renamed or removed export
 *   drops out;
 * - after a COMPLETE walk, rows whose file the walk no longer lists are deleted, so a deleted,
 *   renamed or newly excluded file drops out. An incomplete walk (a directory that could not be
 *   read) skips this sweep, though a file it re-read still had its own rows replaced; a root that
 *   is missing, or no longer configured, is never walked and so loses nothing. A file that failed to read is still listed, so it keeps
 *   its old rows until it can be read.
 */

const SERVICE_ID = "filesystem";
const SYMBOL_TYPE = "code_symbol";
const EXCERPT_MAX_CHARS = 380;
/** Files that may reach `git blame` (one subprocess each) in one run, over all roots. */
export const BLAME_FILES_PER_RUN = 300;

/** What is left of `BLAME_FILES_PER_RUN`; one object per run, shared by its roots. */
export interface BlameBudget {
  left: number;
}

/** Per-root map of repo-relative code file → the mtime it carried when last indexed. */
export type CodeMtimeMap = Record<string, number>;

/** A 1-based inclusive line range of an indexed excerpt, handed to the blame callback. */
export type SymbolLineRange = { from: number; to: number };

/** One root as the symbol pass needs it; `blame` attributes a read file's excerpt lines. */
export interface SymbolRoot {
  readonly path: string;
  readonly exclude: readonly string[];
  readonly rk: string;
  readonly gitAware: boolean;
  readonly maxFiles?: number;
  readonly blameBudget?: BlameBudget;
  readonly blame: (relNorm: string, ranges: readonly SymbolLineRange[]) => Promise<void>;
}

function symbolIdPrefix(rk: string): string {
  return `sym:${rk}:`;
}

/** A file this run read keeps exactly `keep`: its other `code_symbol` rows are deleted. */
function replaceFileSymbols(
  ctx: SyncContext,
  rk: string,
  relNorm: string,
  keep: readonly string[],
): number {
  return ctx.replaceItemSet(SYMBOL_TYPE, keep, {
    externalIdPrefix: `${symbolIdPrefix(rk)}${relNorm}:`,
    metadataIn: { key: "file", values: [relNorm] },
  });
}

/** After a complete walk: the root's rows whose `file` the walk did not list are deleted. */
function dropUnwalkedFiles(ctx: SyncContext, rk: string, walked: readonly string[]): number {
  return ctx.replaceItemSet(SYMBOL_TYPE, [], {
    externalIdPrefix: symbolIdPrefix(rk),
    metadataNotIn: { key: "file", values: walked },
  });
}

/** Drops the files a complete walk no longer lists; an incomplete walk deletes nothing. */
function pruneAfterWalk(
  ctx: SyncContext,
  rk: string,
  walk: CodeWalkStatus,
  walked: readonly string[],
): number {
  if (walk.complete) return dropUnwalkedFiles(ctx, rk, walked);
  ctx.logger.warn("filesystem: a code walk was incomplete; its stale code_symbol items kept");
  return 0;
}

/** Logs the files past the root's limit, and those left for the next run. */
function logFilesNotIndexed(
  ctx: SyncContext,
  walk: CodeWalkStatus,
  maxFiles: number,
  leftForLater: number,
): void {
  if (walk.capped === true) {
    ctx.logger.warn(
      { maxFiles },
      "filesystem: a root has more code files than code_max_files; the rest are not indexed",
    );
  }
  if (leftForLater > 0) {
    ctx.logger.info({ files: leftForLater }, "filesystem: code files left for the next sync");
  }
}

function readFileTextOrUndefined(fp: string): string | undefined {
  try {
    return readFileSync(fp, "utf8");
  } catch {
    return undefined;
  }
}

function fileMtimeOrFallback(fp: string, fallback: number): number {
  try {
    return statSync(fp).mtimeMs;
  } catch {
    return fallback;
  }
}

/** A symbol to store; only the Python and Go scanner knows the declaration's line. */
type FileSymbol = { name: string; kind: string } & Partial<Pick<CodeSymbol, "line" | "start">>;

function excerptOf(
  src: string,
  lines: readonly string[],
  sym: FileSymbol,
): { text: string; startLine: number | null } {
  const { name, kind, line, start } = sym;
  return line === undefined || start === undefined
    ? excerptWithStartLine(src, name, EXCERPT_MAX_CHARS)
    : symbolExcerpt(lines, { name, kind, line, start }, EXCERPT_MAX_CHARS);
}

function upsertCodeSymbolsForFile(
  ctx: SyncContext,
  symbols: readonly FileSymbol[],
  file: { src: string; root: string; relNorm: string; rk: string; mtime: number; now: number },
): { ids: string[]; blameRanges: SymbolLineRange[] } {
  const { src, root, relNorm, rk, mtime, now } = file;
  const ids: string[] = [];
  const blameRanges: SymbolLineRange[] = [];
  // Only the scanner's symbols are cut by line number.
  const lines = symbols.some((s) => s.line !== undefined) ? src.split(/\r?\n/) : [];
  for (const sym of symbols) {
    const extId = `${symbolIdPrefix(rk)}${relNorm}:${sym.name}:${sym.kind}`;
    const { text: excerpt, startLine } = excerptOf(src, lines, sym);
    const bodyPreview = excerpt === "" ? relNorm : `${relNorm}\n${excerpt}`;
    const metadata: Record<string, unknown> = {
      name: sym.name,
      kind: sym.kind,
      file: relNorm,
      repoRoot: root,
    };
    if (sym.line !== undefined) metadata["line"] = sym.line;
    if (startLine !== null) {
      metadata["excerptStartLine"] = startLine;
      blameRanges.push({ from: startLine, to: startLine + excerpt.split("\n").length - 1 });
    }
    ctx.upsertItem({
      service: SERVICE_ID,
      type: SYMBOL_TYPE,
      externalId: extId,
      title: `${sym.name} (${sym.kind})`,
      bodyPreview,
      url: null,
      canonicalUrl: null,
      modifiedAt: mtime,
      authorId: null,
      metadata,
      pinned: false,
      syncedAt: now,
    });
    ids.push(extId);
  }
  return { ids, blameRanges };
}

/**
 * Indexes a root's exported symbols, SKIPPING every file whose mtime is unchanged since the
 * last run.
 *
 * Without the gate this walked every listed file on EVERY tick and, for each, re-read the source,
 * re-upserted byte-identical symbol rows and spawned one blame subprocess — measured at 47+
 * such spawns per steady-state tick against a real daemon on an idle repo, every 10 minutes,
 * indefinitely.
 *
 * The mtime is read BEFORE the file, so a skip costs one `stat` rather than a full read plus a
 * subprocess. A `stat` failure falls back to `now`, which never matches a recorded mtime — the
 * fail-open direction, re-indexing rather than silently skipping.
 *
 * An entry is recorded ONLY for a file this run actually indexed, or one it skipped because it
 * was already indexed at that mtime. A file that fails to READ records nothing, so the next run
 * retries it. Recording before the read is the tempting shape and it is wrong: a transient
 * permission or IO error would mark the file as done and leave its symbols out of the index
 * until someone edited it, which is silent and looks exactly like a file with no exports.
 *
 * Returns the mtimes to record. Rebuilt from the files actually walked, never merged into the
 * previous map, so a deleted or newly-excluded file drops out on its own and the cursor stays
 * bounded by the same file limit as the walk.
 *
 * At most `BLAME_FILES_PER_RUN` files of a run reach `git blame`. Once they have, the remaining
 * changed files of a git root are left for the next run: such a file records no mtime, stays in the
 * walked list and keeps its old rows. A file that cannot be read, or that declares nothing, does not
 * count, so it cannot hold the others back.
 *
 * The known limit is mtime's own: an edit landing inside the same filesystem timestamp tick as
 * the indexed one is missed until the file changes again. `nimbus connector sync filesystem
 * --full` clears the cursor (`clearConnectorSyncCursor`) and re-indexes everything, over as many
 * runs as the blame limit needs, which is the documented way out. Blame that changes without the file changing — an amend or a rebase — is
 * NOT lost either: the separate `blame` syncable re-blames on a HEAD-ancestor break, which is
 * exactly the case this gate cannot see.
 */
export async function syncFilesystemCodeSymbolsForRoot(
  ctx: SyncContext,
  target: SymbolRoot,
  now: number,
  prevMtimes: CodeMtimeMap,
  prevCounts: NumberMap = {},
): Promise<{
  upserted: number;
  bytes: number;
  deleted: number;
  mtimes: CodeMtimeMap;
  counts: NumberMap;
}> {
  const { path: root, rk } = target;
  let upserted = 0;
  let bytes = 0;
  let deleted = 0;
  const walk: CodeWalkStatus = { complete: true };
  const maxFiles = target.maxFiles ?? CODE_MAX_FILES_DEFAULT;
  const files = listCodeFiles(root, target.exclude, maxFiles, walk);
  const budget = target.blameBudget ?? { left: BLAME_FILES_PER_RUN };
  let leftForLater = 0;
  let read = 0;
  const walked: string[] = [];
  const mtimes: CodeMtimeMap = {};
  const counts: NumberMap = {};
  for (const fp of files) {
    const relNorm = relative(root, fp).replaceAll("\\", "/");
    walked.push(relNorm);
    const mtime = fileMtimeOrFallback(fp, now);
    const known = prevCounts[relNorm];
    // An older cursor recorded no count, so its files are indexed once more to have one.
    if (prevMtimes[relNorm] === mtime && known !== undefined) {
      // Already indexed at this mtime. Carry the entry forward — dropping it would re-index the
      // file next run and defeat the gate.
      mtimes[relNorm] = mtime;
      counts[relNorm] = known;
      continue;
    }
    if (target.gitAware && budget.left <= 0) {
      leftForLater += 1;
      counts[relNorm] = known ?? 0; // its old rows stay
      continue;
    }
    read += 1;
    if (read % FILES_PER_YIELD === 0) await Bun.sleep(0);
    const src = readFileTextOrUndefined(fp);
    if (src === undefined) {
      // Deliberately records NOTHING. A transient read failure — a permission change, a passing
      // IO error — must not mark the file as done: an entry here would make the next run see an
      // unchanged mtime, skip the file, and leave its symbols out of the index until someone
      // edits it. Silent, and indistinguishable from a file with no exported symbols.
      counts[relNorm] = known ?? 0; // its old rows stay
      continue;
    }
    bytes += src.length;
    const symbols = scanCodeSymbols(src, fp) ?? extractExportedSymbols(src, fp);
    const fileResult = upsertCodeSymbolsForFile(ctx, symbols, {
      src,
      root,
      relNorm,
      rk,
      mtime,
      now,
    });
    upserted += fileResult.ids.length;
    counts[relNorm] = fileResult.ids.length;
    deleted += replaceFileSymbols(ctx, rk, relNorm, fileResult.ids);
    if (target.gitAware && fileResult.blameRanges.length > 0) {
      budget.left -= 1;
      await target.blame(relNorm, fileResult.blameRanges); // NOSONAR S9382: one `git blame` subprocess at a time (one per indexed file of the root), and this file's mtime is recorded below only once its blame has landed
    }
    // Recorded only here, once the file has actually been read and indexed — the single point
    // that makes "this mtime is in the map" mean "this content is in the index".
    mtimes[relNorm] = mtime;
  }
  deleted += pruneAfterWalk(ctx, rk, walk, walked);
  logFilesNotIndexed(ctx, walk, maxFiles, leftForLater);
  // An incomplete walk prunes nothing, so what it did not reach still has its rows.
  const held = walk.complete ? counts : { ...prevCounts, ...counts };
  return { upserted, bytes, deleted, mtimes, counts: held };
}
