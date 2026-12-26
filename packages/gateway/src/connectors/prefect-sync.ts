import type { Syncable, SyncContext } from "../sync/types.ts";
import { connectorFetch } from "./_lib/fetch-outcome.ts";
import { trimTrailingSlash } from "./_lib/field-helpers.ts";
import { bareArrayPage, runSinglePassPaginatedSync } from "./_lib/paginated-sync.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { mapPrefectDeploymentToItem } from "./prefect-deployment-mapping.ts";
import { syncPrefectRuns } from "./prefect-runs.ts";

const SERVICE_ID = "prefect";
const CURSOR_PREFIX = "nimbus-prefect1:";
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

type PrefectCursorV1 = { pass: number };

function pass1Cursor(): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, { pass: 1 } satisfies PrefectCursorV1);
}

export type PrefectSyncableOptions = {
  ensurePrefectMcpRunning: () => Promise<void>;
};

interface PrefectCreds {
  readonly apiUrl: string;
  readonly apiKey: string;
}

async function loadCreds(ctx: SyncContext): Promise<PrefectCreds | null> {
  const apiUrl = (await ctx.getSecret("api_url"))?.trim() ?? "";
  const apiKey = (await ctx.getSecret("api_key"))?.trim() ?? "";
  // Both keys are required for spawn/sync to keep wiring uniform — a keyless
  // self-hosted Prefect Server still gets a placeholder api_key.
  if (apiUrl === "" || apiKey === "") {
    return null;
  }
  return { apiUrl: trimTrailingSlash(apiUrl), apiKey };
}

/**
 * Prefect's list endpoints are POST-with-body filters, not GET query-string
 * endpoints. POST `<api_url>/deployments/filter` with `{ limit, offset, sort }`
 * returns a bare JSON array of deployment objects.
 */
function prefectPost(
  ctx: SyncContext,
  creds: PrefectCreds,
  path: string,
  body: Record<string, unknown>,
) {
  return connectorFetch(ctx, SERVICE_ID, `${creds.apiUrl}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${creds.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
  });
}

function deploymentsFilter(ctx: SyncContext, creds: PrefectCreds, offset: number) {
  return prefectPost(ctx, creds, "/deployments/filter", {
    limit: PAGE_SIZE,
    offset,
    sort: "CREATED_DESC",
  });
}

export function createPrefectSyncable(options: PrefectSyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 30,
    // The POST /deployments/filter endpoint returns a bare array with no
    // total count; walk a single forward offset pass per cycle, stopping on
    // a short/empty page or the page cap.
    async sync(ctx, cursor) {
      const result = await runSinglePassPaginatedSync(ctx, cursor, {
        what: "prefect flows",
        ensureRunning: options.ensurePrefectMcpRunning,
        loadCreds: () => loadCreds(ctx),
        pass1Cursor,
        maxPages: MAX_PAGES,
        startPage: 0,
        fetchPage: (creds, page) => deploymentsFilter(ctx, creds, page * PAGE_SIZE),
        parsePage: (parsed) => bareArrayPage(parsed, PAGE_SIZE),
        map: (raw, creds, now) =>
          mapPrefectDeploymentToItem(raw, { apiUrl: creds.apiUrl, syncedAt: now }),
      });
      // Flow runs are a best-effort second pass: a failure here never fails the deployment sync.
      const creds = await loadCreds(ctx);
      if (creds === null) {
        return result;
      }
      try {
        const runs = await syncPrefectRuns(
          ctx,
          (path, body) => prefectPost(ctx, creds, path, body),
          Date.now(),
        );
        return {
          ...result,
          itemsUpserted: result.itemsUpserted + runs.upserted,
          bytesTransferred: (result.bytesTransferred ?? 0) + runs.bytes,
        };
      } catch (err) {
        ctx.logger.warn({ serviceId: SERVICE_ID, err }, "prefect run sync failed");
        return result;
      }
    },
  };
}
