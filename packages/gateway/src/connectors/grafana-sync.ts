// The Grafana sync: the dashboards, and the alerts Grafana evaluates itself. Neither read holds the other up:
// what one of them brought is stored, then the run fails with the other's error.

import { clampSyncTitle, syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { httpFailed, mayNotRead, roundFailed, unreadableAnswer } from "../sync/request-failed.ts";
import {
  RateLimitError,
  type Syncable,
  type SyncContext,
  SyncRequestFailedError,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import { parseFiringAlerts } from "./monitoring/firing-alerts.ts";
import {
  cursorOf,
  type FiringMarks,
  marksOf,
  storeFiringAlerts,
} from "./monitoring/firing-sync.ts";
import {
  type MonitoringAnswer,
  type MonitoringFetch,
  monitoringAnswer,
} from "./monitoring/monitoring-request.ts";
import { asRecord } from "./unknown-record.ts";

const SERVICE_ID = "grafana";
const CURSOR_PREFIX = "nimbus-grafana1:";

export type GrafanaSyncableOptions = {
  ensureGrafanaMcpRunning: () => Promise<void>;
  readonly fetchImpl?: MonitoringFetch;
};

type Part = { readonly bytes: number; readonly stored: number };
type AlertsPart = Part & { readonly marks: FiringMarks; readonly left: number };

/** The dashboards' error, with what the alerts of the same run have reached. */
function failedAfterAlerts(err: unknown, marks: FiringMarks): unknown {
  return err instanceof SyncRequestFailedError
    ? roundFailed(err.message, cursorOf(CURSOR_PREFIX, marks))
    : err;
}

class Reader {
  constructor(
    private readonly ctx: SyncContext,
    private readonly root: string,
    private readonly token: string,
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
      auth: { token: this.token, username: null, password: null },
      what,
      fetchImpl: this.fetchImpl,
    });
  }

  async dashboards(): Promise<Part> {
    const what = "grafana dashboards";
    const { status, text } = await this.#get("/api/search", { type: "dash-db", limit: "30" }, what);
    if (status < 200 || status > 299) {
      this.ctx.logger.warn({ serviceId: SERVICE_ID, status }, "grafana sync: search failed");
      throw httpFailed(what, status);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw unreadableAnswer(what, text);
    }
    return { bytes: text.length, stored: this.#storeDashboards(parsed) };
  }

  #storeDashboards(parsed: unknown): number {
    const now = Date.now();
    let stored = 0;
    for (const item of Array.isArray(parsed) ? (parsed as unknown[]) : []) {
      const row = asRecord(item);
      const uid = row?.["uid"];
      const title = row?.["title"];
      if (typeof uid !== "string" || uid === "") continue;
      this.ctx.upsertItem({
        service: SERVICE_ID,
        type: "dashboard",
        externalId: uid,
        title: clampSyncTitle(typeof title === "string" && title !== "" ? title : uid),
        bodyPreview: "",
        url: null,
        canonicalUrl: null,
        modifiedAt: now,
        authorId: null,
        metadata: { uid },
        pinned: false,
        syncedAt: now,
      });
      stored += 1;
    }
    return stored;
  }

  /** What fires now. A read that failed changes no stored alert. */
  async alerts(marks: FiringMarks): Promise<AlertsPart> {
    const what = "grafana alerts";
    const { status, text, serverNowMs } = await this.#get(
      "/api/alertmanager/grafana/api/v2/alerts",
      {},
      what,
    );
    const nowMs = serverNowMs ?? Date.now();
    if (status === 404) {
      this.ctx.logger.warn({ serviceId: SERVICE_ID }, "grafana sync: this server has no alerting");
      // Switched off since: nothing fires there any more, so what was open closes.
      if (marks.alertsRead)
        return {
          bytes: 0,
          ...storeFiringAlerts(this.ctx, SERVICE_ID, { firing: [], marks, nowMs }),
        };
      return { bytes: 0, stored: 0, marks, left: 0 };
    }
    if (status === 403) throw mayNotRead(what, "alerts");
    if (status < 200 || status > 299) throw httpFailed(what, status);
    const firing = parseFiringAlerts(text, this.ctx.monitoringSettings().serviceLabel, nowMs);
    if (firing === null) throw unreadableAnswer(what, text);
    return {
      bytes: text.length,
      ...storeFiringAlerts(this.ctx, SERVICE_ID, { firing, marks, nowMs }),
    };
  }
}

/** Dashboards that could not be read do not keep the alerts from being read; a rate limit does. */
async function dashboardsOrFailure(
  reader: Reader,
): Promise<{ readonly dashboards: Part | null; readonly failure: unknown }> {
  try {
    return { dashboards: await reader.dashboards(), failure: null };
  } catch (err) {
    if (err instanceof RateLimitError) throw err;
    return { dashboards: null, failure: err };
  }
}

export function createGrafanaSyncable(options: GrafanaSyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 120 * 1000,
    initialSyncDepthDays: 1,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureGrafanaMcpRunning();
      const base = (await ctx.getSecret("url"))?.trim() ?? "";
      const token = (await ctx.getSecret("api_token"))?.trim() ?? "";
      if (base === "" || token === "") {
        return syncNoopResult(cursor, t0);
      }
      const reader = new Reader(ctx, base.replace(/\/$/, ""), token, options.fetchImpl);
      const { dashboards, failure } = await dashboardsOrFailure(reader);
      let alerts: AlertsPart;
      try {
        alerts = await reader.alerts(marksOf(cursor, CURSOR_PREFIX));
      } catch (err) {
        throw dashboards !== null || err instanceof RateLimitError ? err : failure;
      }
      if (dashboards === null) throw failedAfterAlerts(failure, alerts.marks);
      return {
        ...syncPassCursorSuccess(
          t0,
          dashboards.bytes + alerts.bytes,
          cursorOf(CURSOR_PREFIX, alerts.marks),
          dashboards.stored + alerts.stored,
        ),
        ...(alerts.left === 0 ? {} : { truncated: "alert cap" }),
      };
    },
  };
}
