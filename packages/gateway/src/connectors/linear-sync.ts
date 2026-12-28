import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { linearPost, linearRequireIssuesData } from "./linear-sync/api.ts";
import { SERVICE_ID } from "./linear-sync/base.ts";
import { linearUpsertIssueNodes } from "./linear-sync/issue-row.ts";
import { SYNC_QUERY } from "./linear-sync/queries.ts";
import {
  type LinearSyncableOptions,
  linearProjectsIfDue,
  linearSnapshotIfDue,
} from "./linear-sync/side-passes.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";

export { ISSUE_FIELDS, SNAPSHOT_QUERY } from "./linear-sync/queries.ts";
export type { LinearSyncableOptions } from "./linear-sync/side-passes.ts";

const CURSOR_PREFIX = "nimbus-lnr1:";

/**
 * `snapAt`: epoch ms of the last "my open work" snapshot ATTEMPT (success or failure). `projAt`: the
 * same for the project listing (Phase 10 PM2). An older cursor without either just means "due now".
 */
type LinearSyncCursorV1 = { since: string; snapAt?: number; projAt?: number };

function encodeCursor(c: LinearSyncCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

function decodeCursor(raw: string | null): LinearSyncCursorV1 | null {
  const rec = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX);
  if (rec === null) {
    return null;
  }
  const since = rec["since"];
  if (typeof since !== "string" || since === "") {
    return null;
  }
  const snapAt = rec["snapAt"];
  const projAt = rec["projAt"];
  return {
    since,
    ...(typeof snapAt === "number" && Number.isFinite(snapAt) ? { snapAt } : {}),
    ...(typeof projAt === "number" && Number.isFinite(projAt) ? { projAt } : {}),
  };
}

export function createLinearSyncable(options: LinearSyncableOptions): Syncable {
  const initialSyncDepthDays = 30;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 60 * 1000,
    initialSyncDepthDays,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureLinearMcpRunning();
      const apiKey = await ctx.getSecret("api_key");
      if (apiKey === null || apiKey === "") {
        return syncNoopResult(cursor, t0);
      }

      const prev = decodeCursor(cursor);
      const now = Date.now();
      // Honors `SyncContext.historyFloorMs` (opt-in, see `sync/types.ts`) on a
      // COLD START only — `prev.since` is always more recent.
      const defaultFloorMs = now - initialSyncDepthDays * 86_400_000;
      const coldFloorMs =
        ctx.historyFloorMs !== undefined && Number.isFinite(ctx.historyFloorMs)
          ? ctx.historyFloorMs
          : defaultFloorMs;
      const sinceGt = prev?.since ?? new Date(coldFloorMs).toISOString();

      await ctx.rateLimiter.acquire("linear");

      let pageAfter: string | null = null;
      let upserted = 0;
      let bytesTransferred = 0;
      let maxUpdated = prev?.since ?? sinceGt;

      for (;;) {
        const variables: Record<string, unknown> = {
          first: 50,
          gt: sinceGt,
        };
        if (pageAfter !== null) {
          variables["after"] = pageAfter;
        }
        const payload = JSON.stringify({
          query: SYNC_QUERY,
          variables,
        });
        const res = await linearPost(apiKey, payload);
        bytesTransferred += res.text.length;

        const data = linearRequireIssuesData(ctx, res);
        const { nodes, pageInfo } = data.issues;
        const batch = linearUpsertIssueNodes(ctx, nodes, maxUpdated);
        upserted += batch.count;
        maxUpdated = batch.maxUpdated;

        if (pageInfo.hasNextPage && pageInfo.endCursor !== null && pageInfo.endCursor !== "") {
          pageAfter = pageInfo.endCursor;
          continue;
        }
        break;
      }

      const snapAt = await linearSnapshotIfDue(ctx, apiKey, prev?.snapAt, options);
      const projAt = await linearProjectsIfDue(ctx, apiKey, prev?.projAt);
      const nextCursor = encodeCursor({
        since: maxUpdated,
        ...(snapAt === undefined ? {} : { snapAt }),
        projAt,
      });

      return syncPassCursorSuccess(t0, bytesTransferred, nextCursor, upserted);
    },
  };
}
