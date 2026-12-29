import { existsSync, statSync } from "node:fs";

import type { NimbusFilesystemRootToml } from "../config/filesystem-toml.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { rootKey } from "../util/root-key.ts";
import {
  createImportRun,
  finishImportRun,
  type ImportFsReaders,
  type ImportRun,
  syncFilesystemImportsForRoot,
} from "./filesystem-v2-imports.ts";
import {
  BLAME_FILES_PER_RUN,
  type BlameBudget,
  type CodeMtimeMap,
  syncFilesystemCodeSymbolsForRoot,
} from "./filesystem-v2-symbols.ts";
import { decodeCursor, encodeCursor, type FsCursorV1 } from "./filesystem-v2-sync/cursor.ts";
import { type BlameRange, blameIndexedExcerptRanges } from "./filesystem-v2-sync/git.ts";
import { syncFilesystemGitCommits } from "./filesystem-v2-sync/history.ts";
import {
  MEDIA_MAX_FILES_PER_ROOT,
  syncFilesystemMediaForRoot,
} from "./filesystem-v2-sync/media.ts";
import { syncFilesystemPackageDeps } from "./filesystem-v2-sync/package-deps.ts";
import { isGitRepo, SERVICE_ID } from "./filesystem-v2-sync/roots.ts";
import { type CountMaps, type NumberMap, sumCounts } from "./folder-counts.ts";

export {
  type BlameRange,
  gitBlameLinePorcelain,
  gitLogRecords,
  mergeRanges,
} from "./filesystem-v2-sync/git.ts";
export {
  collectMediaFiles,
  type FoundMediaFile,
  mimeTypeForMediaExtension,
  syncFilesystemMediaForRoot,
} from "./filesystem-v2-sync/media.ts";

/** Run-wide state: the decoded cursor every root reads, and the next-cursor maps each root fills. */
interface FilesystemRunState {
  readonly prev: FsCursorV1;
  readonly nextTips: Record<string, string>;
  readonly nextCodeMtimes: Record<string, CodeMtimeMap>;
  readonly nextCodeCounts: CountMaps;
  readonly nextFound: CountMaps;
  readonly imports: ImportRun;
  readonly blameBudget: BlameBudget;
  readonly now: number;
}

/**
 * One configured root's share of a run, in a fixed order: git commits, package deps, code
 * symbols, imports, then media. A root that is missing or not a directory contributes nothing,
 * and is never walked, so its `code_import` items are never pruned (the prune is per walked root).
 */
async function syncFilesystemRoot(
  ctx: SyncContext,
  rootCfg: NimbusFilesystemRootToml,
  run: FilesystemRunState,
): Promise<{ upserted: number; bytes: number; deleted: number }> {
  const root = rootCfg.path;
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return { upserted: 0, bytes: 0, deleted: 0 };
  }
  const { prev, now } = run;
  const rk = rootKey(root);
  let upserted = 0;
  let bytes = 0;
  let deleted = 0;
  const found: NumberMap = {};
  run.nextFound[rk] = found;

  if (rootCfg.gitAware) {
    const g = await syncFilesystemGitCommits(
      ctx,
      root,
      rk,
      now,
      run.nextTips,
      prev.tips[`git:${root}`],
    );
    upserted += g.upserted;
    bytes += g.bytes;
    found["commits"] = g.found;
  }

  if (rootCfg.dependencyGraph) {
    const d = syncFilesystemPackageDeps(ctx, root, rootCfg.exclude, rk, now);
    upserted += d.upserted;
    bytes += d.bytes;
    found["dependencies"] = d.upserted; // every manifest is read on every run
  }

  if (rootCfg.codeIndex) {
    const blame = (relNorm: string, ranges: readonly BlameRange[]) =>
      blameIndexedExcerptRanges(ctx, root, relNorm, ranges);
    const maxFiles = rootCfg.codeMaxFiles === undefined ? {} : { maxFiles: rootCfg.codeMaxFiles };
    const symbolRoot = {
      path: root,
      exclude: rootCfg.exclude,
      rk,
      gitAware: isGitRepo(root),
      blame,
      blameBudget: run.blameBudget,
      ...maxFiles,
    };
    const c = await syncFilesystemCodeSymbolsForRoot(
      ctx,
      symbolRoot,
      now,
      prev.codeMtimes[rk] ?? {},
      prev.codeCounts[rk] ?? {},
    );
    upserted += c.upserted;
    bytes += c.bytes;
    deleted += c.deleted;
    run.nextCodeMtimes[rk] = c.mtimes;
    run.nextCodeCounts[rk] = c.counts;
    found["symbols"] = sumCounts(c.counts);
    const i = await syncFilesystemImportsForRoot(
      ctx,
      run.imports,
      { path: root, exclude: rootCfg.exclude, rk, ...maxFiles },
      now,
    );
    upserted += i.upserted;
    bytes += i.bytes;
    found["imports"] = sumCounts(run.imports.counts[rk] ?? {});
  }

  if (rootCfg.mediaIndex) {
    const m = syncFilesystemMediaForRoot(ctx, root, rootCfg.exclude, MEDIA_MAX_FILES_PER_ROOT, now);
    upserted += m.upserted;
    bytes += m.bytes;
    found["media"] = m.upserted;
  }
  return { upserted, bytes, deleted };
}

/** What each pass found under each root (`rootKey`), as the stored cursor says. */
export function filesystemFoundCounts(cursor: string | null): CountMaps {
  return decodeCursor(cursor).found;
}

export type FilesystemV2SyncableOptions = {
  roots: readonly NimbusFilesystemRootToml[];
  /** The import pass's filesystem readers; tests inject failing ones. */
  importReaders?: ImportFsReaders;
  /** Files per run that may reach `git blame`, over all roots; tests lower it. */
  blameFilesPerRun?: number;
};

export function createFilesystemV2Syncable(options: FilesystemV2SyncableOptions): Syncable {
  const initialSyncDepthDays = 30;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      if (options.roots.length === 0) {
        return syncNoopResult(cursor, t0);
      }
      await ctx.rateLimiter.acquire("filesystem");
      const prev = decodeCursor(cursor);
      const nextTips: Record<string, string> = { ...prev.tips };
      // Rebuilt per run rather than copied from `prev`: a root dropped from config, or a file
      // deleted from a root, must leave the cursor instead of accumulating in it forever.
      const nextCodeMtimes: Record<string, CodeMtimeMap> = {};
      let upserted = 0;
      let symbolsDeleted = 0;
      const now = Date.now();
      let bytes = 0;
      const imports = createImportRun(prev.importMtimes, options.importReaders, prev.importCounts);
      const nextCodeCounts: CountMaps = {};
      const nextFound: CountMaps = {};
      const blameBudget = { left: options.blameFilesPerRun ?? BLAME_FILES_PER_RUN };
      const run: FilesystemRunState = {
        prev,
        nextTips,
        nextCodeMtimes,
        nextCodeCounts,
        nextFound,
        imports,
        blameBudget,
        now,
      };

      for (const rootCfg of options.roots) {
        const r = await syncFilesystemRoot(ctx, rootCfg, run); // NOSONAR S9382: one root at a time - each root's pass spawns git subprocesses (`git log`, a `git blame` per changed file), so concurrent roots would multiply the spawns and interleave the index writes
        upserted += r.upserted;
        bytes += r.bytes;
        symbolsDeleted += r.deleted;
      }
      const itemsDeleted = finishImportRun(ctx, imports) + symbolsDeleted;

      return {
        ...syncPassCursorSuccess(
          t0,
          bytes,
          encodeCursor({
            tips: nextTips,
            codeMtimes: nextCodeMtimes,
            importMtimes: imports.next,
            found: nextFound,
            codeCounts: nextCodeCounts,
            importCounts: imports.counts,
          }),
          upserted,
        ),
        itemsDeleted,
      };
    },
  };
}
