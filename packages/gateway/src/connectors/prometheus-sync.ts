// The read-only Prometheus connector: a gateway-only sync (no MCP server) that asks the server which alerts
// fired since the last run and stores one `prometheus:alert` item per time an alert goes off.
//
// Everything that decides what is stored is read and checked before anything is written, so a run that
// fails leaves the alerts and the cursor as they were. "Now" is the server's clock. What is open is read
// from the index, not kept in the cursor, so a lost cursor makes no second item.

import { addressChanged, addressRefused, unreadableAnswer } from "../sync/request-failed.ts";
import type { Syncable, SyncContext, SyncResult } from "../sync/types.ts";
import { errorText } from "../util/error-text.ts";
import { parseJsonObject } from "../util/json-object.ts";
import {
  type AlertSeries,
  advanceEpisodes,
  CONTINUE_MS,
  type Episode,
  type MuteState,
  mergeSeries,
} from "./monitoring/alert-episodes.ts";
import { alertItem, capNewEpisodes } from "./monitoring/alert-item.ts";
import {
  type ActiveAlert,
  MuteJudge,
  parseActiveAlerts,
  parseSilences,
  type Silence,
} from "./monitoring/alert-mutes.ts";
import { monitoringBase } from "./monitoring/monitoring-base-url.ts";
import {
  type MonitoringAuth,
  type MonitoringFetch,
  monitoringGet,
} from "./monitoring/monitoring-request.ts";
import { firingQuery, parseRange, parseServerTime, parseSummaries } from "./prometheus-api.ts";
import { numberField } from "./unknown-record.ts";

const SERVICE_ID = "prometheus";
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** One request covers this much, so an answer stays small. */
const WINDOW_MS = 6 * 60 * MINUTE_MS;
/** Asked again each time, for samples that were written late. */
const OVERLAP_MS = 2 * MINUTE_MS;

type Mutes = {
  readonly active: readonly ActiveAlert[];
  readonly silences: readonly Silence[];
};

type Server = { readonly root: string; readonly auth: MonitoringAuth };

const PROMETHEUS_KEYS = {
  url: "base_url",
  token: "token",
  username: "username",
  password: "password",
} as const;

const ALERTMANAGER_KEYS = {
  url: "alertmanager_url",
  token: "alertmanager_token",
  username: "alertmanager_username",
  password: "alertmanager_password",
} as const;

type ServerKeys = typeof PROMETHEUS_KEYS | typeof ALERTMANAGER_KEYS;

/**
 * Address and secrets as one pair, or null when no address is stored. The address is read again at the end:
 * a sign-in that replaces both meanwhile must not send an old secret to a new address.
 */
async function readServer(
  ctx: SyncContext,
  keys: ServerKeys,
  what: string,
): Promise<Server | null> {
  const read = async (key: ServerKeys[keyof ServerKeys]): Promise<string | null> => {
    const value = (await ctx.getSecret(key))?.trim() ?? "";
    return value === "" ? null : value;
  };
  const address = await read(keys.url);
  if (address === null) return null;
  const auth: MonitoringAuth = {
    token: await read(keys.token),
    username: await read(keys.username),
    password: await read(keys.password),
  };
  if ((await read(keys.url)) !== address) throw addressChanged(what);
  const hasSecret = auth.token !== null || auth.username !== null || auth.password !== null;
  const base = monitoringBase(address, hasSecret);
  if (base.kind !== "ok") throw addressRefused(what);
  return { root: base.root, auth };
}

type Start = {
  /** Up to where the last run read; null on the first one. */
  readonly untilMs: number | null;
  /** Alerts that were there before Nimbus looked may not be stored yet: the first run, or the cap cut it off. */
  readonly leftSome: boolean;
};

function startOf(cursor: string | null): Start {
  const parsed = parseJsonObject(cursor);
  const untilMs = parsed === null ? null : (numberField(parsed, "untilMs") ?? null);
  return { untilMs, leftSome: untilMs === null || parsed?.["leftSome"] === true };
}

/** Whole minutes, both ends included; windows share no minute (`mergeSeries` adds up what it gets). */
export function rangeWindows(
  untilMs: number | null,
  nowMs: number,
): { readonly fromMs: number; readonly toMs: number }[] {
  const lastMs = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
  const resumeMs = untilMs === null ? 0 : Math.floor(untilMs / MINUTE_MS) * MINUTE_MS - OVERLAP_MS;
  // The upper bound is for a server clock that was set back since the last run.
  let fromMs = Math.min(Math.max(lastMs - DAY_MS + MINUTE_MS, resumeMs), lastMs - OVERLAP_MS);
  const windows: { fromMs: number; toMs: number }[] = [];
  while (fromMs <= lastMs) {
    windows.push({ fromMs, toMs: Math.min(fromMs + WINDOW_MS - MINUTE_MS, lastMs) });
    fromMs += WINDOW_MS;
  }
  return windows;
}

class Reader {
  bytes = 0;
  constructor(
    private readonly ctx: SyncContext,
    private readonly server: Server,
    private readonly fetchImpl: MonitoringFetch | undefined,
  ) {}

  async get(path: string, params: Record<string, string>, what: string): Promise<string> {
    await this.ctx.rateLimiter.acquire(SERVICE_ID);
    const text = await monitoringGet({
      ...this.server,
      path,
      params: new URLSearchParams(params),
      what,
      fetchImpl: this.fetchImpl,
    });
    this.bytes += text.length;
    return text;
  }

  async serverNow(): Promise<number> {
    const what = "prometheus: time";
    const text = await this.get("/api/v1/query", { query: "time()" }, what);
    const nowMs = parseServerTime(text);
    if (nowMs === null) throw unreadableAnswer(what, text);
    return nowMs;
  }

  async firing(
    windows: ReturnType<typeof rangeWindows>,
    serviceLabel: string,
  ): Promise<AlertSeries[]> {
    const what = "prometheus: alerts";
    const out: AlertSeries[] = [];
    for (const { fromMs, toMs } of windows) {
      const range = { start: String(fromMs / 1000), end: String(toMs / 1000), step: "60" };
      const text = await this.get(
        "/api/v1/query_range",
        { query: firingQuery(serviceLabel), ...range },
        what,
      );
      const series = parseRange(text, serviceLabel);
      if (series === null) throw unreadableAnswer(what, text);
      out.push(...series);
    }
    return out;
  }

  /** Null when Alertmanager could not be read: a warning, because the alerts themselves are known. */
  async mutes(): Promise<Mutes | null> {
    const what = "alertmanager";
    try {
      const alerts = await this.get("/api/v2/alerts", {}, what);
      const active = parseActiveAlerts(alerts);
      if (active === null) throw unreadableAnswer(what, alerts);
      const text = await this.get("/api/v2/silences", {}, what);
      const silences = parseSilences(text);
      if (silences === null) throw unreadableAnswer(what, text);
      return { active, silences };
    } catch (err) {
      this.#warn(err, "prometheus: Alertmanager not read");
      return null;
    }
  }

  /** Only a text beside the alert: a failed read is a warning, and the stored text stays. */
  async summaries(serviceLabel: string): Promise<ReadonlyMap<string, string>> {
    try {
      return parseSummaries(
        await this.get("/api/v1/alerts", {}, "prometheus: summaries"),
        serviceLabel,
      );
    } catch (err) {
      this.#warn(err, "prometheus: summaries not read");
      return new Map();
    }
  }

  #warn(err: unknown, message: string): void {
    this.ctx.logger.warn({ serviceId: SERVICE_ID, err: errorText(err) }, message);
  }
}

function store(
  ctx: SyncContext,
  alerts: readonly { readonly episode: Episode; readonly muted: MuteState }[],
  summaries: ReadonlyMap<string, string>,
  isBaseline: (episode: Episode) => boolean,
): void {
  const syncedAtMs = Date.now();
  ctx.writeBatch(() => {
    for (const { episode, muted } of alerts) {
      ctx.upsertItem(
        alertItem({
          service: SERVICE_ID,
          episode,
          summary: episode.status === "open" ? summaries.get(episode.keyHash) : undefined,
          muted,
          baseline: isBaseline(episode),
          syncedAtMs,
        }),
      );
    }
  });
}

export function createPrometheusSyncable(
  options: { readonly fetchImpl?: MonitoringFetch } = {},
): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 2 * MINUTE_MS,
    initialSyncDepthDays: 1,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      const server = await readServer(ctx, PROMETHEUS_KEYS, "prometheus");
      if (server === null) {
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      }
      const alertmanager = await readServer(ctx, ALERTMANAGER_KEYS, "alertmanager");
      const { serviceLabel } = ctx.monitoringSettings();
      const reader = new Reader(ctx, server, options.fetchImpl);
      const nowMs = await reader.serverNow();
      const start = startOf(cursor);
      const windows = rangeWindows(start.untilMs, nowMs);
      const seen = await reader.firing(windows, serviceLabel);
      const summaries = await reader.summaries(serviceLabel);
      const fromMs = windows[0]?.fromMs ?? nowMs;
      const { kept, left } = capNewEpisodes(
        advanceEpisodes({
          stored: ctx.alertEpisodes(fromMs - CONTINUE_MS),
          seen: mergeSeries(seen),
          fromMs,
          nowMs,
        }),
      );
      if (left > 0) {
        ctx.logger.warn({ serviceId: SERVICE_ID, left }, "prometheus: too many new alerts");
      }
      const muteReader =
        alertmanager === null || kept.length === 0
          ? null
          : new Reader(ctx, alertmanager, options.fetchImpl);
      const mutes = (await muteReader?.mutes()) ?? null;
      const judge = new MuteJudge({
        nowMs,
        active: mutes?.active ?? null,
        silences: mutes?.silences ?? null,
        serviceLabel,
      });
      // Before the write, which must not wait for it.
      const alerts = kept.map((episode) => ({ episode, muted: judge.stateOf(episode) }));
      if (judge.ranOut) {
        ctx.logger.warn(
          { serviceId: SERVICE_ID },
          "prometheus: too many silences to check them all",
        );
      }
      const isBaseline = (e: Episode): boolean =>
        (start.untilMs === null && e.status === "closed") || (start.leftSome && !e.openedExact);
      store(ctx, alerts, summaries, isBaseline);
      return {
        cursor: JSON.stringify({
          v: 1,
          untilMs: nowMs,
          ...(start.leftSome && left > 0 ? { leftSome: true } : {}),
        }),
        itemsUpserted: kept.length,
        itemsDeleted: 0,
        hasMore: false,
        durationMs: Math.round(performance.now() - t0),
        bytesTransferred: reader.bytes + (muteReader?.bytes ?? 0),
        ...(left === 0 ? {} : { truncated: "alert cap" }),
      };
    },
  };
}
