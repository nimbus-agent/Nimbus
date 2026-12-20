import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { connectorFetch } from "./_lib/fetch-outcome.ts";
import { type ParsedPage, runSinglePassPaginatedSync } from "./_lib/paginated-sync.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { asRecord, numberField } from "./unknown-record.ts";
import { mapVercelDeploymentToItem } from "./vercel-deployment-mapping.ts";
import { mapVercelProjectToItem } from "./vercel-project-mapping.ts";

const SERVICE_ID = "vercel";
const CURSOR_PREFIX = "nimbus-vercel1:";
const BASE = "https://api.vercel.com";
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

type VercelCursorV1 = { pass: number };

function pass1Cursor(): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, { pass: 1 } satisfies VercelCursorV1);
}

export type VercelSyncableOptions = {
  ensureVercelMcpRunning: () => Promise<void>;
};

interface VercelCreds {
  readonly token: string;
  readonly teamId: string | null;
}

async function loadCreds(ctx: SyncContext): Promise<VercelCreds | null> {
  const token = (await ctx.getSecret("token"))?.trim() ?? "";
  if (token === "") {
    return null;
  }
  const teamRaw = (await ctx.getSecret("team_id"))?.trim() ?? "";
  return { token, teamId: teamRaw === "" ? null : teamRaw };
}

function deploymentsPath(creds: VercelCreds, until: number | null): string {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (until !== null) {
    params.set("until", String(until));
  }
  if (creds.teamId !== null) {
    params.set("teamId", creds.teamId);
  }
  return `/v6/deployments?${params.toString()}`;
}

function projectsPath(creds: VercelCreds, from: string): string {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (from !== "") {
    params.set("from", from);
  }
  if (creds.teamId !== null) {
    params.set("teamId", creds.teamId);
  }
  return `/v10/projects?${params.toString()}`;
}

function parseVercelProjectsPage(parsed: unknown): ParsedPage {
  if (Array.isArray(parsed)) {
    return { items: parsed, hasMore: false };
  }

  const root = asRecord(parsed);
  const items = root !== undefined && Array.isArray(root["projects"]) ? root["projects"] : [];
  const pagination = asRecord(root?.["pagination"]);
  const nextValue = pagination?.["next"];
  const next =
    typeof nextValue === "string"
      ? nextValue
      : typeof nextValue === "number" && Number.isFinite(nextValue)
        ? String(nextValue)
        : "";

  return {
    items,
    hasMore: next !== "" && items.length > 0,
    nextPageCursor: next,
  };
}

function bytesOf(result: SyncResult): number {
  return result.bytesTransferred ?? 0;
}

function vercelGet(ctx: SyncContext, creds: VercelCreds, path: string) {
  return connectorFetch(ctx, SERVICE_ID, `${BASE}${path}`, {
    headers: { Authorization: `Bearer ${creds.token}`, Accept: "application/json" },
  });
}

function parseVercelPage(parsed: unknown): {
  items: unknown[];
  hasMore: boolean;
  nextPageCursor: string;
} {
  const deployments = (() => {
    const v = asRecord(parsed)?.["deployments"];
    return Array.isArray(v) ? v : [];
  })();
  const pagination = asRecord(asRecord(parsed)?.["pagination"]);
  const next = pagination === undefined ? null : (numberField(pagination, "next") ?? null);
  return {
    items: deployments,
    hasMore: next !== null && deployments.length > 0,
    nextPageCursor: next === null ? "" : String(next),
  };
}

export function createVercelSyncable(options: VercelSyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 30,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureVercelMcpRunning();

      const creds = await loadCreds(ctx);
      if (creds === null) {
        return syncNoopResult(cursor, t0);
      }

      const alreadyRunning = async (): Promise<void> => {};
      const alreadyLoaded = (): Promise<VercelCreds> => Promise.resolve(creds);

      const deployments = await runSinglePassPaginatedSync(ctx, cursor, {
        ensureRunning: alreadyRunning,
        loadCreds: alreadyLoaded,
        pass1Cursor,
        maxPages: MAX_PAGES,
        startPage: 0,
        fetchPage: (c, _page, pageCursor) =>
          vercelGet(ctx, c, deploymentsPath(c, pageCursor === "" ? null : Number(pageCursor))),
        parsePage: (parsed) => parseVercelPage(parsed),
        map: (raw, _c, now) => mapVercelDeploymentToItem(raw, { syncedAt: now }),
      });

      const projects = await runSinglePassPaginatedSync(ctx, cursor, {
        ensureRunning: alreadyRunning,
        loadCreds: alreadyLoaded,
        pass1Cursor,
        maxPages: MAX_PAGES,
        startPage: 0,
        fetchPage: async (c, _page, pageCursor) => {
          try {
            return await vercelGet(ctx, c, projectsPath(c, pageCursor));
          } catch (error) {
            ctx.logger.warn({ serviceId: SERVICE_ID, error }, "Vercel project fetch failed");
            return { kind: "http_error", bytes: 0, status: 0 };
          }
        },
        parsePage: (parsed) => parseVercelProjectsPage(parsed),
        map: (raw, _c, now) => mapVercelProjectToItem(raw, { syncedAt: now }),
      });

      return {
        ...deployments,
        itemsUpserted: deployments.itemsUpserted + projects.itemsUpserted,
        bytesTransferred: bytesOf(deployments) + bytesOf(projects),
        durationMs: Math.round(performance.now() - t0),
      };
    },
  };
}
