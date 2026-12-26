import {
  DEFAULT_NIMBUS_WORKDAY_TOML,
  type NimbusWorkdayToml,
} from "../config/nimbus-toml-workday.ts";
import { Config } from "../config.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { httpFailed, notJson, requireAccessToken, unreachable } from "../sync/request-failed.ts";
import {
  type Syncable,
  type SyncContext,
  type SyncRequestFailedError,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import { upsertMapped } from "./_lib/paginated-sync.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import {
  mapJobPostingToItem,
  mapReportRowToItem,
  mapTimeOffToItem,
  mapWorkerToItem,
  type WorkdayMapContext,
} from "./workday-mappers.ts";

const SERVICE_ID = "workday";
const CURSOR_PREFIX = "nimbus-workday1:";
const MAX_PAGES = 20;

type FetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>;

interface WorkdayCursorV1 {
  workerOffset: number;
  timeOffOffset: number;
  jobPostingOffset: number;
}

interface DomainState {
  offset: number;
  hasMore: boolean;
}

function decodeCursor(cursor: string | null): WorkdayCursorV1 | null {
  const rec = decodeNimbusJsonCursorObject(cursor, CURSOR_PREFIX);
  if (
    rec === null ||
    !("workerOffset" in rec && "timeOffOffset" in rec && "jobPostingOffset" in rec)
  ) {
    return null;
  }
  const workerOffset = rec["workerOffset"];
  const timeOffOffset = rec["timeOffOffset"];
  const jobPostingOffset = rec["jobPostingOffset"];
  return {
    workerOffset: typeof workerOffset === "number" ? workerOffset : 0,
    timeOffOffset: typeof timeOffOffset === "number" ? timeOffOffset : 0,
    jobPostingOffset: typeof jobPostingOffset === "number" ? jobPostingOffset : 0,
  };
}

function buildNextCursor(
  workerOffset: number,
  timeOffOffset: number,
  jobPostingOffset: number,
): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, {
    workerOffset,
    timeOffOffset,
    jobPostingOffset,
  } satisfies WorkdayCursorV1);
}

function trimSlash(s: string): string {
  return s.replace(/\/$/, "");
}

function restBase(tenantHost: string, tenant: string): string {
  return `${trimSlash(tenantHost)}/ccx/api/staffing/v6/${encodeURIComponent(tenant)}`;
}

function daysAgoIso(days: number): string {
  const d = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function sameTenantHost(reportUrl: string, tenantHost: string): boolean {
  try {
    return new URL(reportUrl).host === new URL(tenantHost).host;
  } catch {
    return false;
  }
}

function reportRowsFrom(root: unknown): unknown[] {
  // Workday RaaS JSON wraps rows under "Report_Entry"; fall back to a bare array.
  const entry = (root as { Report_Entry?: unknown })?.Report_Entry;
  if (Array.isArray(entry)) return entry;
  return Array.isArray(root) ? root : [];
}

type DomainPage = { rows: unknown[]; bytes: number; failure: SyncRequestFailedError | null };

async function fetchDomainPage(
  ctx: SyncContext,
  url: string,
  token: string,
  fetchFn: FetchFn,
): Promise<DomainPage> {
  await ctx.rateLimiter.acquire(SERVICE_ID);
  const res = await fetchFn(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  const bytes = text.length;
  if (!res.ok) {
    ctx.logger.warn(
      { serviceId: SERVICE_ID, status: res.status, url },
      "workday domain fetch failed",
    );
    return { rows: [], bytes, failure: httpFailed("workday list", res.status) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { rows: [], bytes, failure: notJson("workday list") };
  }
  const data =
    parsed !== null && typeof parsed === "object" && "data" in (parsed as Record<string, unknown>)
      ? (parsed as Record<string, unknown>)["data"]
      : parsed;
  return { rows: Array.isArray(data) ? data : [], bytes, failure: null };
}

/** A page after the first: one that gets no answer is a failed page, so what was read is kept. */
async function fetchLaterPage(
  ctx: SyncContext,
  url: string,
  token: string,
  fetchFn: FetchFn,
): Promise<DomainPage> {
  try {
    return await fetchDomainPage(ctx, url, token, fetchFn);
  } catch (err) {
    ctx.logger.warn({ serviceId: SERVICE_ID, err }, "workday page error; keeping the pages read");
    return { rows: [], bytes: 0, failure: unreachable("workday list") };
  }
}

interface WalkDomainArgs {
  ctx: SyncContext;
  baseUrl: string;
  token: string;
  fetchFn: FetchFn;
  startOffset: number;
  mapper: (raw: unknown, mapCtx: WorkdayMapContext) => ReturnType<typeof mapWorkerToItem>;
  mapCtx: WorkdayMapContext;
  extraParams?: Record<string, string>;
}

type DomainResult = {
  upserted: number;
  totalBytes: number;
  nextOffset: number;
  hasMore: boolean;
  /** Why the first page was not read; a later page's failure keeps what was read. */
  failure: SyncRequestFailedError | null;
};

async function walkDomain(args: WalkDomainArgs): Promise<DomainResult> {
  const { ctx, baseUrl, token, fetchFn, startOffset, mapper, mapCtx, extraParams } = args;
  let upserted = 0;
  let totalBytes = 0;
  let offset = startOffset;
  let hasMore = false;
  let failure: SyncRequestFailedError | null = null;
  const pageSize = 50;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const params = new URLSearchParams({
      limit: String(pageSize),
      offset: String(offset),
      ...extraParams,
    });
    const url = `${baseUrl}?${params.toString()}`;
    const fetchPage = page === 0 ? fetchDomainPage : fetchLaterPage;
    const read = await fetchPage(ctx, url, token, fetchFn);
    const { rows } = read;
    totalBytes += read.bytes;
    if (read.failure !== null) {
      if (page === 0) failure = read.failure;
      break;
    }
    upserted += upsertMapped(ctx, rows, (raw) => mapper(raw, mapCtx));
    if (rows.length < pageSize) {
      hasMore = false;
      offset += rows.length;
      break;
    }
    offset += rows.length;
    hasMore = true;
  }

  return { upserted, totalBytes, nextOffset: offset, hasMore, failure };
}

/** What the run attempted and what failed, over the REST lists and the RaaS reports. */
interface Parts {
  attempted: number;
  readonly failures: unknown[];
}

// Walk a single Workday domain, logging+swallowing its errors so one domain's failure does not
// abort the others (returns null on a throw). Keeps `sync` flat (cognitive complexity).
async function runDomain(
  args: WalkDomainArgs,
  domain: string,
  parts: Parts,
): Promise<DomainResult | null> {
  parts.attempted += 1;
  try {
    const result = await walkDomain(args);
    if (result.failure !== null) parts.failures.push(result.failure);
    return result;
  } catch (err) {
    args.ctx.logger.warn(
      { serviceId: SERVICE_ID, domain, err },
      `${domain} domain error; continuing`,
    );
    parts.failures.push(err);
    return null;
  }
}

interface RaasReportsArgs {
  ctx: SyncContext;
  reports: NimbusWorkdayToml["reports"];
  tenantHost: string;
  token: string;
  fetchFn: FetchFn;
  mapCtx: WorkdayMapContext;
  parts: Parts;
}

// Fetch each configured RaaS report (one request per URL) under same-host egress enforcement,
// upserting its rows. A skipped/failed report is logged+swallowed so one bad report does not abort
// the rest. Extracted to keep `sync` under the cognitive-complexity budget (S3776).
async function syncRaasReports(
  args: RaasReportsArgs,
): Promise<{ bytes: number; upserted: number }> {
  const { ctx, reports, tenantHost, token, fetchFn, mapCtx, parts } = args;
  let bytes = 0;
  let upserted = 0;
  for (const report of reports) {
    if (!sameTenantHost(report.url, tenantHost)) {
      ctx.logger.warn(
        { serviceId: SERVICE_ID, reportLabel: report.label, url: report.url },
        "workday report url host does not match tenant host; skipping",
      );
      continue;
    }
    parts.attempted += 1;
    try {
      await ctx.rateLimiter.acquire(SERVICE_ID); // NOSONAR S9382: one report at a time through the shared Workday rate limiter - the configured report list is uncapped, and each report's warnings and index writes land in config order
      const res = await fetchFn(report.url, { headers: { Authorization: `Bearer ${token}` } }); // NOSONAR S9382: one report request in flight at a time (see the acquire above)
      const text = await res.text(); // NOSONAR S9382: reads this report's own response body, inside the deliberately sequential loop
      bytes += text.length;
      if (!res.ok) {
        ctx.logger.warn(
          { serviceId: SERVICE_ID, reportLabel: report.label, status: res.status },
          "workday report fetch failed; skipping",
        );
        parts.failures.push(httpFailed("workday report", res.status));
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        ctx.logger.warn(
          { serviceId: SERVICE_ID, reportLabel: report.label },
          "workday report response is not valid JSON; skipping",
        );
        parts.failures.push(notJson("workday report"));
        continue;
      }
      for (const row of reportRowsFrom(parsed)) {
        const mapped = mapReportRowToItem(row, report, mapCtx);
        if (mapped !== null) {
          ctx.upsertItem(mapped);
          upserted += 1;
        }
      }
    } catch (err) {
      ctx.logger.warn(
        { serviceId: SERVICE_ID, reportLabel: report.label, err },
        "workday report fetch error; skipping",
      );
      parts.failures.push(err);
    }
  }
  return { bytes, upserted };
}

export type WorkdaySyncableOptions = {
  ensureWorkdayMcpRunning: () => Promise<void>;
  loadWorkdayConfig?: () => NimbusWorkdayToml;
  fetchFn?: FetchFn;
  /**
   * Test seam only. It takes NO arguments: production never supplies this option
   * (`assemble-sync-registrations.ts` does not set it) and every test mock ignored the vault it was
   * handed, so the parameter existed solely to thread a vault handle through a callback — the exact
   * shape the narrowing removes.
   */
  loadAccessToken?: () => Promise<string>;
  /** Override the tenant host used for same-host egress enforcement (tests only). */
  tenantHost?: string;
};

export function createWorkdaySyncable(options: WorkdaySyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 30,

    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureWorkdayMcpRunning();

      if (options.loadAccessToken === undefined) {
        const oauth = await ctx.getSecret("oauth");
        if (oauth === null || oauth === "") {
          return syncNoopResult(cursor, t0);
        }
      }
      const accessToken = await requireAccessToken(
        "workday sign-in",
        options.loadAccessToken ?? (() => ctx.accessToken()),
      );

      const loadConfig = options.loadWorkdayConfig ?? (() => DEFAULT_NIMBUS_WORKDAY_TOML);
      const workdayConfig = loadConfig();
      const fetchFn: FetchFn = options.fetchFn ?? (globalThis.fetch as FetchFn);

      const prev = decodeCursor(cursor);
      const effectiveTenantHost = options.tenantHost ?? Config.workdayTenantHost;
      const base = restBase(effectiveTenantHost, Config.workdayTenant);
      const mapCtx: WorkdayMapContext = {
        syncedAt: Date.now(),
        tenantHost: effectiveTenantHost,
        tenant: Config.workdayTenant,
      };

      let totalUpserted = 0;
      let totalBytes = 0;
      const domainState: Record<"worker" | "timeOff" | "jobPosting", DomainState> = {
        worker: { offset: prev?.workerOffset ?? 0, hasMore: false },
        timeOff: { offset: prev?.timeOffOffset ?? 0, hasMore: false },
        jobPosting: { offset: prev?.jobPostingOffset ?? 0, hasMore: false },
      };

      const parts: Parts = { attempted: 0, failures: [] };

      // Domain 1: /workers
      const worker = await runDomain(
        {
          ctx,
          baseUrl: `${base}/workers`,
          token: accessToken,
          fetchFn,
          startOffset: domainState.worker.offset,
          mapper: mapWorkerToItem,
          mapCtx,
        },
        "workers",
        parts,
      );
      if (worker !== null) {
        totalUpserted += worker.upserted;
        totalBytes += worker.totalBytes;
        domainState.worker = { offset: worker.nextOffset, hasMore: worker.hasMore };
      }

      // Domain 2: /timeOff (bounded by timeOffHistoryDays)
      const timeOff = await runDomain(
        {
          ctx,
          baseUrl: `${base}/timeOff`,
          token: accessToken,
          fetchFn,
          startOffset: domainState.timeOff.offset,
          mapper: mapTimeOffToItem,
          mapCtx,
          extraParams: { from: daysAgoIso(workdayConfig.timeOffHistoryDays) },
        },
        "timeOff",
        parts,
      );
      if (timeOff !== null) {
        totalUpserted += timeOff.upserted;
        totalBytes += timeOff.totalBytes;
        domainState.timeOff = { offset: timeOff.nextOffset, hasMore: timeOff.hasMore };
      }

      // Domain 3: /jobRequisitions
      const jobPosting = await runDomain(
        {
          ctx,
          baseUrl: `${base}/jobRequisitions`,
          token: accessToken,
          fetchFn,
          startOffset: domainState.jobPosting.offset,
          mapper: mapJobPostingToItem,
          mapCtx,
        },
        "jobRequisitions",
        parts,
      );
      if (jobPosting !== null) {
        totalUpserted += jobPosting.upserted;
        totalBytes += jobPosting.totalBytes;
        domainState.jobPosting = { offset: jobPosting.nextOffset, hasMore: jobPosting.hasMore };
      }

      // RaaS reports: one fetch per report URL, same-host egress enforcement
      const reports = await syncRaasReports({
        ctx,
        reports: workdayConfig.reports,
        tenantHost: effectiveTenantHost,
        token: accessToken,
        fetchFn,
        mapCtx,
        parts,
      });
      // Every list and report failed: the run failed. A thrown error keeps its own arm.
      if (parts.failures.length === parts.attempted) throw parts.failures[0];
      totalBytes += reports.bytes;
      totalUpserted += reports.upserted;

      const nextCursor = buildNextCursor(
        domainState.worker.offset,
        domainState.timeOff.offset,
        domainState.jobPosting.offset,
      );

      return {
        ...syncPassCursorSuccess(t0, totalBytes, nextCursor, totalUpserted),
        hasMore:
          domainState.worker.hasMore ||
          domainState.timeOff.hasMore ||
          domainState.jobPosting.hasMore,
      };
    },
  };
}
