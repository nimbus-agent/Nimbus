// The Datadog sync: the monitors, and which of their groups alert now. Nothing is written before the whole
// list is there, so a page that fails closes no alert.

import { clampSyncTitle, syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { httpFailed, tooLarge, unreadableAnswer } from "../sync/request-failed.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { DowntimeLookup, monitorsToAsk } from "./monitoring/datadog-downtimes.ts";
import {
  alertingMonitorIds,
  type DatadogMonitor,
  firingMonitors,
  parseMonitorPage,
} from "./monitoring/datadog-monitors.ts";
import { cursorOf, marksOf, storeFiringAlerts } from "./monitoring/firing-sync.ts";
import {
  type MonitoringAnswer,
  type MonitoringFetch,
  monitoringAnswer,
} from "./monitoring/monitoring-request.ts";

const SERVICE_ID = "datadog";
const CURSOR_PREFIX = "nimbus-dd1:";
const PAGE_SIZE = 1000;
const MAX_PAGES = 50;

export type DatadogSyncableOptions = {
  ensureDatadogMcpRunning: () => Promise<void>;
  readonly fetchImpl?: MonitoringFetch;
};

type MonitorList = {
  readonly monitors: readonly DatadogMonitor[];
  readonly bytes: number;
  /** Datadog's clock when the first page was made. */
  readonly nowMs: number;
};

class Reader {
  constructor(
    private readonly ctx: SyncContext,
    private readonly root: string,
    private readonly headers: Readonly<Record<string, string>>,
    private readonly fetchImpl: MonitoringFetch | undefined,
  ) {}

  async #get(
    path: string,
    params: Record<string, string>,
    what: string,
  ): Promise<MonitoringAnswer> {
    await this.ctx.rateLimiter.acquire(SERVICE_ID);
    return await monitoringAnswer({
      root: this.root,
      path,
      params: new URLSearchParams(params),
      auth: { headers: this.headers },
      what,
      fetchImpl: this.fetchImpl,
    });
  }

  async monitors(): Promise<MonitorList> {
    const what = "datadog monitors";
    // A monitor that moves between two pages while they are read comes twice.
    const byId = new Map<string, DatadogMonitor>();
    let bytes = 0;
    let clockMs: number | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { status, text, serverNowMs } = await this.#get(
        "/api/v1/monitor",
        { group_states: "alert", page: String(page), page_size: String(PAGE_SIZE) },
        what,
      );
      if (status < 200 || status > 299) {
        this.ctx.logger.warn({ serviceId: SERVICE_ID, status }, "datadog sync: monitors failed");
        throw httpFailed(what, status);
      }
      const parsed = parseMonitorPage(text);
      if (parsed === null) throw unreadableAnswer(what, text);
      bytes += text.length;
      clockMs ??= serverNowMs;
      for (const m of parsed.monitors) if (!byId.has(m.id)) byId.set(m.id, m);
      if (parsed.rawCount < PAGE_SIZE) {
        return { monitors: [...byId.values()], bytes, nowMs: clockMs ?? Date.now() };
      }
    }
    throw tooLarge(what);
  }

  async downtimes(monitorIds: readonly string[]): Promise<DowntimeLookup> {
    const lookup = new DowntimeLookup(
      (id) =>
        this.#get(
          `/api/v2/monitor/${encodeURIComponent(id)}/downtime_matches`,
          { "page[limit]": "100" },
          "datadog downtimes",
        ),
      (why) =>
        this.ctx.logger.warn({ serviceId: SERVICE_ID, why }, "datadog sync: downtimes not read"),
    );
    await lookup.read(monitorIds);
    return lookup;
  }
}

function storeMonitors(ctx: SyncContext, monitors: readonly DatadogMonitor[]): void {
  const now = Date.now();
  for (const { id, name } of monitors) {
    ctx.upsertItem({
      service: SERVICE_ID,
      type: "monitor",
      externalId: id,
      title: clampSyncTitle(name),
      bodyPreview: "",
      url: null,
      canonicalUrl: null,
      modifiedAt: now,
      authorId: null,
      metadata: { monitorId: id },
      pinned: false,
      syncedAt: now,
    });
  }
}

export function createDatadogSyncable(options: DatadogSyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 120 * 1000,
    initialSyncDepthDays: 1,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureDatadogMcpRunning();
      const apiKey = (await ctx.getSecret("api_key"))?.trim() ?? "";
      const appKey = (await ctx.getSecret("app_key"))?.trim() ?? "";
      if (apiKey === "" || appKey === "") {
        return syncNoopResult(cursor, t0);
      }
      const site = (await ctx.getSecret("site"))?.trim() || "datadoghq.com";
      const headers = { "DD-API-KEY": apiKey, "DD-APPLICATION-KEY": appKey };
      const reader = new Reader(ctx, `https://api.${site}`, headers, options.fetchImpl);

      const { monitors, bytes, nowMs } = await reader.monitors();
      const downtimes = await reader.downtimes(monitorsToAsk(alertingMonitorIds(monitors), nowMs));
      const firing = firingMonitors(
        monitors,
        ctx.monitoringSettings().serviceLabel,
        nowMs,
        (id, group, grouped) => downtimes.muteOf(id, group, grouped),
      );
      storeMonitors(ctx, monitors);
      const marks = marksOf(cursor, CURSOR_PREFIX);
      const alerts = storeFiringAlerts(ctx, SERVICE_ID, { firing, marks, nowMs });
      return {
        ...syncPassCursorSuccess(
          t0,
          bytes,
          cursorOf(CURSOR_PREFIX, alerts.marks),
          monitors.length + alerts.stored,
        ),
        ...(alerts.left === 0 ? {} : { truncated: "alert cap" }),
      };
    },
  };
}
