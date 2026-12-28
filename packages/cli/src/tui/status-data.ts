/**
 * What `connector.listStatus` and `watcher.list` return, read. An answer of the wrong shape is
 * `null` (shown as unavailable); a single row that is not understood is skipped.
 */
import { WATCHER_RECENT_FIRE_WINDOW_MS } from "./constants.ts";
import type { IpcPollState } from "./useIpcPoll.ts";

export interface ConnectorRow {
  readonly serviceId: string;
  readonly status: "ok" | "syncing" | "paused" | "backoff" | "error";
  readonly healthState: string | undefined;
}

export interface WatcherRow {
  readonly id: string;
  readonly name: string;
  readonly enabled: number;
  readonly lastFiredAt: number | null;
}

const STATUSES: ReadonlySet<unknown> = new Set(["ok", "syncing", "paused", "backoff", "error"]);

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function connectorRow(row: unknown): ConnectorRow | null {
  const { serviceId, status, healthState } = record(row);
  if (typeof serviceId !== "string" || !STATUSES.has(status)) {
    return null;
  }
  return {
    serviceId,
    status: status as ConnectorRow["status"],
    healthState: typeof healthState === "string" ? healthState : undefined,
  };
}

function watcherRow(row: unknown): WatcherRow | null {
  const { id, name, enabled, last_fired_at: fired } = record(row);
  if (typeof id !== "string" || typeof name !== "string" || typeof enabled !== "number") {
    return null;
  }
  if (fired !== null && typeof fired !== "number") {
    return null;
  }
  return { id, name, enabled, lastFiredAt: fired };
}

export function parseConnectors(data: unknown): ConnectorRow[] | null {
  return Array.isArray(data) ? data.map(connectorRow).filter((r) => r !== null) : null;
}

/** `watcher.list` returns `{ watchers: [...] }`, not a bare array. */
export function parseWatchers(data: unknown): WatcherRow[] | null {
  const rows = record(data)["watchers"];
  return Array.isArray(rows) ? rows.map(watcherRow).filter((r) => r !== null) : null;
}

/** `last_fired_at` records a finished fire, so "fired" means within the recent window. */
export function recentlyFired(rows: readonly WatcherRow[], now: number): WatcherRow[] {
  return rows.filter(
    (r) => r.lastFiredAt !== null && now - r.lastFiredAt <= WATCHER_RECENT_FIRE_WINDOW_MS,
  );
}

/** `ok` and `syncing` are ok, `backoff` and `error` need attention, `paused` is in neither. */
function connectorText(rows: readonly ConnectorRow[]): string {
  const configured = rows.filter((r) => r.healthState !== "not_configured");
  const ok = configured.filter((r) => r.status === "ok" || r.status === "syncing").length;
  const attention = configured.filter((r) => r.status === "backoff" || r.status === "error").length;
  const connectors = ok === 1 ? "connector" : "connectors";
  return `${String(ok)} ${connectors} ok · ${String(attention)} need${attention === 1 ? "s" : ""} attention`;
}

type Poll = Pick<IpcPollState<unknown>, "data" | "error" | "stale">;

/** Nothing while the first answer is on its way or when none fired; that they are unknown is said. */
function watcherPart(watchers: Poll, now: number): string {
  if (watchers.data === undefined && watchers.error === null) {
    return "";
  }
  const rows = parseWatchers(watchers.data);
  if (rows === null) {
    return " · watchers unavailable";
  }
  const fired = recentlyFired(rows, now).length;
  if (fired === 0) {
    return "";
  }
  return ` · ${String(fired)} ${fired === 1 ? "watcher" : "watchers"} fired`;
}

/** The right half of the status line. A count is only shown for an answer that was understood. */
export function statusText(connectors: Poll, watchers: Poll, now: number): string {
  if (connectors.data === undefined) {
    return connectors.error === null ? "checking connectors…" : "connector status unavailable";
  }
  const rows = parseConnectors(connectors.data);
  if (rows === null) {
    return "connector status unavailable";
  }
  const fired = watcherPart(watchers, now);
  const stale = connectors.stale || (fired !== "" && watchers.stale) ? " (stale)" : "";
  return `${connectorText(rows)}${fired}${stale}`;
}
