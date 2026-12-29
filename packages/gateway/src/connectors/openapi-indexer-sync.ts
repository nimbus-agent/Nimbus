import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import type { NimbusFilesystemRootToml } from "../config/filesystem-toml.ts";
import type { ApiEndpointWrite } from "../index/api-endpoint-store.ts";
import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import { syncNoopResult } from "../sync/types.ts";
import { rootKey } from "../util/root-key.ts";
import {
  type CountMaps,
  decodeFolderPassCursor,
  encodeFolderPassCursor,
  type FolderPassCursor,
  type NumberMap,
  sumCounts,
} from "./folder-counts.ts";
import { DEFAULT_OPENAPI_CONFIG, type OpenapiConfig } from "./openapi-indexer-config.ts";
import { discoverSpecFiles } from "./openapi-indexer-discovery.ts";
import { type ParsedEndpoint, parseSpec } from "./openapi-indexer-parsing.ts";
import { inferServiceName } from "./openapi-indexer-service-name.ts";

// connectorFetch opt-out: indexes filesystem OpenAPI/AsyncAPI specs, not paginated HTTP.
const SERVICE_ID = "openapi";
const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
const INITIAL_SYNC_DEPTH_DAYS = 365;

export type OpenapiSyncStats = {
  skippedTooLarge: number;
  skippedParseFailed: number;
  skippedNotASpec: number;
};

export type OpenapiIndexerSyncableOptions = {
  roots: readonly NimbusFilesystemRootToml[];
  config?: OpenapiConfig;
};

export type OpenapiIndexerSyncable = Syncable & {
  getLastSyncStats(): OpenapiSyncStats;
};

function specKey(specPath: string): string {
  return createHash("sha256").update(specPath).digest("hex").slice(0, 12);
}

function externalIdFor(specPath: string, ep: ParsedEndpoint): string {
  return `${specKey(specPath)}#${ep.method}:${ep.path}`;
}

function buildEndpointWrite(args: {
  specPath: string;
  serviceName: string;
  specVersion: string;
  ep: ParsedEndpoint;
  mtimeMs: number;
  syncedAt: number;
}): ApiEndpointWrite {
  const externalId = externalIdFor(args.specPath, args.ep);
  const id = `${SERVICE_ID}:${externalId}`;
  return {
    item: {
      service: SERVICE_ID,
      type: "api_endpoint",
      externalId,
      title: `${args.ep.method} ${args.ep.path}`,
      bodyPreview:
        args.ep.operationId === undefined
          ? args.ep.tags.join(" ").trim()
          : `${args.ep.operationId} ${args.ep.tags.join(" ")}`.trim(),
      modifiedAt: args.mtimeMs,
      metadata: {
        service_name: args.serviceName,
        spec_file: args.specPath,
        operation_id: args.ep.operationId ?? null,
        tags: args.ep.tags,
        deprecated: args.ep.deprecated,
        spec_version: args.specVersion,
      },
      syncedAt: args.syncedAt,
    },
    endpoint: {
      id,
      serviceName: args.serviceName,
      path: args.ep.path,
      method: args.ep.method,
      operationId: args.ep.operationId ?? null,
      tags: args.ep.tags,
      deprecated: args.ep.deprecated,
      specPath: args.specPath,
      specVersion: args.specVersion,
      mtimeMs: args.mtimeMs,
    },
  };
}

function readSpecIfNewer(
  specPath: string,
  tip: number,
): { source: string; mtimeMs: number } | null {
  let mtimeMs = 0;
  let source: string | undefined;
  let fd: number | undefined;
  try {
    fd = openSync(specPath, "r");
    mtimeMs = fstatSync(fd).mtimeMs;
    if (mtimeMs > tip) {
      source = readFileSync(fd, "utf8");
    }
  } catch {
    // file disappeared / unreadable — skip to next entry
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
  return source === undefined ? null : { source, mtimeMs };
}

function recordSkippedSpec(stats: OpenapiSyncStats, reason: string): void {
  if (reason === "too_large") stats.skippedTooLarge++;
  else if (reason === "parse_failed") stats.skippedParseFailed++;
  else if (reason === "not_a_spec") stats.skippedNotASpec++;
}

type SpecIngestTotals = { upserted: number; deleted: number; nextTip: number };

function ingestSpecPath(
  ctx: SyncContext,
  args: {
    specPath: string;
    root: string;
    config: OpenapiConfig;
    tip: number;
    now: number;
    stats: OpenapiSyncStats;
    totals: SpecIngestTotals;
  },
): number | undefined {
  const { specPath, root, config, tip, now, stats, totals } = args;
  const read = readSpecIfNewer(specPath, tip);
  if (read === null) {
    return undefined; // unchanged, or unreadable: the last count stands
  }
  const parsed = parseSpec({
    absPath: specPath,
    source: read.source,
    maxBytes: config.maxSpecBytes,
  });
  if (parsed.kind === "skipped") {
    recordSkippedSpec(stats, parsed.reason);
    ctx.logger.warn({ specPath, reason: parsed.reason }, "openapi-indexer: skipped spec");
    return 0;
  }
  const serviceName = inferServiceName({ specPath, infoTitle: parsed.infoTitle, rootPath: root });
  const keep = new Set<string>();
  const writes: ApiEndpointWrite[] = [];
  for (const ep of parsed.endpoints) {
    const write = buildEndpointWrite({
      specPath,
      serviceName,
      specVersion: parsed.specVersion,
      ep,
      mtimeMs: read.mtimeMs,
      syncedAt: now,
    });
    keep.add(write.endpoint.id);
    writes.push(write);
  }
  const { upserted: perSpecUpserted, deleted: perSpecDeleted } = ctx.writeApiEndpointsForSpec({
    specPath,
    endpoints: writes,
    keepIds: keep,
    syncedAt: now,
  });
  totals.upserted += perSpecUpserted;
  totals.deleted += perSpecDeleted;
  if (read.mtimeMs > totals.nextTip) {
    totals.nextTip = read.mtimeMs;
  }
  return writes.length;
}

type SpecRun = {
  readonly config: OpenapiConfig;
  readonly state: FolderPassCursor;
  readonly now: number;
  readonly stats: OpenapiSyncStats;
  readonly totals: SpecIngestTotals;
  readonly found: CountMaps;
  readonly files: CountMaps;
};

/** One root's specs. Where a folder cannot be read, what was found there before is kept. */
function ingestRoot(ctx: SyncContext, root: string, run: SpecRun): void {
  const rk = rootKey(root);
  const before = run.state.files[rk] ?? {};
  let complete = true;
  const entries = discoverSpecFiles(root, {
    maxWalkDepth: run.config.maxWalkDepth,
    ignoreGlobs: run.config.ignoreGlobs,
    onUnreadable: () => {
      complete = false;
    },
  });
  const counts: NumberMap = {};
  for (const specPath of entries) {
    const key = specKey(specPath);
    const { config, state, now, stats, totals } = run;
    const known = before[key];
    // A spec without a count (new here, or from an older cursor) is read whatever its date.
    const tip = known === undefined ? 0 : state.tip;
    const endpoints = ingestSpecPath(ctx, { specPath, root, config, tip, now, stats, totals });
    const count = endpoints ?? known;
    if (count !== undefined) counts[key] = count;
  }
  const held = complete ? counts : { ...before, ...counts };
  run.files[rk] = held;
  const total = sumCounts(held);
  // Nothing found and not all read: "nothing" is not known.
  if (complete || total > 0) run.found[rk] = { endpoints: total };
}

export function createOpenapiIndexerSyncable(
  options: OpenapiIndexerSyncableOptions,
): OpenapiIndexerSyncable {
  const config = options.config ?? DEFAULT_OPENAPI_CONFIG;
  let lastStats: OpenapiSyncStats = {
    skippedTooLarge: 0,
    skippedParseFailed: 0,
    skippedNotASpec: 0,
  };
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: DEFAULT_INTERVAL_MS,
    initialSyncDepthDays: INITIAL_SYNC_DEPTH_DAYS,
    getLastSyncStats(): OpenapiSyncStats {
      return lastStats;
    },
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      if (options.roots.length === 0) {
        return syncNoopResult(cursor, t0);
      }
      await ctx.rateLimiter.acquire("filesystem");
      const state = decodeFolderPassCursor(cursor);
      const now = Date.now();
      const stats: OpenapiSyncStats = {
        skippedTooLarge: 0,
        skippedParseFailed: 0,
        skippedNotASpec: 0,
      };
      const totals: SpecIngestTotals = { upserted: 0, deleted: 0, nextTip: state.tip };

      const run: SpecRun = { config, state, now, stats, totals, found: {}, files: {} };
      for (const rootCfg of options.roots) {
        ingestRoot(ctx, rootCfg.path, run);
      }

      lastStats = stats;
      return {
        cursor: encodeFolderPassCursor({ tip: totals.nextTip, found: run.found, files: run.files }),
        itemsUpserted: totals.upserted,
        itemsDeleted: totals.deleted,
        hasMore: false,
        durationMs: Math.round(performance.now() - t0),
      };
    },
  };
}
