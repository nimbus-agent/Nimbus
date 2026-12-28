/** The items a handoff follows, their state history, and which of them are in scope. */

import type { Database } from "bun:sqlite";
import { ONCALL_SOURCE_SERVICE } from "../oncall-shift-types.ts";
import type { HandoffServiceBinding, HandoffSource } from "./types.ts";

type ItemRow = {
  id: string;
  title: string;
  url: string | null;
  metadata: string | null;
};

export type Tracked = {
  source: HandoffSource;
  itemId: string;
  title: string;
  url: string | null;
  status: string | null;
  severity: string | null;
  openedAtMs: number | null;
  /** The provider's resolution/close time, when the row carries one. */
  endedAtMs: number | null;
  ended: boolean;
  acknowledged: boolean | null;
  pagerdutyServiceId: string | null;
  tags: readonly string[];
};

export type HistoryRow = {
  item_id: string;
  service: string;
  type: string;
  key: string;
  old_value: string | null;
  new_value: string | null;
  observed_at_ms: number;
  source_at_ms: number | null;
};

export function record(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function str(m: Record<string, unknown>, k: string): string | null {
  const v = m[k];
  return typeof v === "string" && v !== "" ? v : null;
}

export function num(m: Record<string, unknown>, k: string): number | null {
  const v = m[k];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function sourceOf(service: string): HandoffSource {
  return service === "pagerduty" ? "pagerduty" : "jsm";
}

export function readTracked(db: Database, source: HandoffSource): Tracked[] {
  const service = ONCALL_SOURCE_SERVICE[source];
  const type = source === "pagerduty" ? "incident" : "alert";
  const rows = db
    .query("SELECT id, title, url, metadata FROM item WHERE service = ? AND type = ?")
    .all(service, type) as ItemRow[];
  const out: Tracked[] = [];
  for (const r of rows) {
    const m = record(r.metadata);
    if (m === null) continue;
    const status = str(m, "status");
    const lower = status?.toLowerCase() ?? null;
    const endedValue = source === "pagerduty" ? "resolved" : "closed";
    out.push({
      source,
      itemId: r.id,
      title: r.title,
      url: r.url,
      status,
      severity: str(m, source === "pagerduty" ? "severity" : "priority"),
      openedAtMs: num(m, "opened_at_ms"),
      endedAtMs: num(m, source === "pagerduty" ? "resolved_at_ms" : "closed_at_ms"),
      ended: lower === endedValue,
      acknowledged: typeof m["acknowledged"] === "boolean" ? m["acknowledged"] : null,
      pagerdutyServiceId: str(m, "pagerduty_service_id"),
      tags: Array.isArray(m["tags"])
        ? (m["tags"] as unknown[]).filter((t): t is string => typeof t === "string")
        : [],
    });
  }
  return out;
}

export type Scope = {
  pdIds: ReadonlySet<string> | null;
  tags: ReadonlySet<string> | null;
  serviceIds: ReadonlySet<string> | null;
};

export function resolveScope(
  service: string | undefined,
  configs: readonly HandoffServiceBinding[],
): Scope | "no_match" {
  if (service === undefined) return { pdIds: null, tags: null, serviceIds: null };
  const term = service.trim().toLowerCase();
  const cfg = configs.filter((c) => c.serviceId.toLowerCase() === term);
  if (cfg.length > 0) {
    return {
      pdIds: new Set(cfg.flatMap((c) => c.pagerdutyServices)),
      tags: new Set(cfg.flatMap((c) => c.jsmAlertTags.map((t) => t.trim().toLowerCase()))),
      serviceIds: new Set(cfg.map((c) => c.serviceId)),
    };
  }
  const byPd = configs.filter((c) => c.pagerdutyServices.some((p) => p.toLowerCase() === term));
  if (byPd.length > 0) {
    return {
      pdIds: new Set([service.trim()]),
      tags: new Set(),
      serviceIds: new Set(byPd.map((c) => c.serviceId)),
    };
  }
  return "no_match";
}

/**
 * The configured service ids a `service` argument resolves to (the same rule the item lanes use), `null` for no
 * filter, `"no_match"` when it names nothing configured. The incident-record sections (IC9a) filter on it.
 */
export function handoffServiceIds(
  service: string | undefined,
  configs: readonly HandoffServiceBinding[],
): ReadonlySet<string> | null | "no_match" {
  const scope = resolveScope(service, configs);
  return scope === "no_match" ? "no_match" : scope.serviceIds;
}

export function inScope(t: Tracked, scope: Scope): boolean {
  if (scope.pdIds === null) return true;
  if (t.source === "pagerduty") {
    return t.pagerdutyServiceId !== null && scope.pdIds.has(t.pagerdutyServiceId);
  }
  return t.tags.some((tag) => scope.tags?.has(tag.trim().toLowerCase()) === true);
}

export function readHistory(db: Database, fromMs: number): HistoryRow[] {
  return db
    .query(
      `SELECT item_id, service, type, key, old_value, new_value, observed_at_ms, source_at_ms
         FROM item_history
        WHERE ((service = 'pagerduty' AND type = 'incident') OR (service = 'jira' AND type = 'alert'))
          AND observed_at_ms >= ?
        ORDER BY observed_at_ms, id`,
    )
    .all(fromMs) as HistoryRow[];
}

export function openAt(t: Tracked, toMs: number, atNow: boolean): "open" | "closed" | "unknown" {
  if (t.openedAtMs !== null && t.openedAtMs > toMs) return "closed";
  if (atNow) return t.ended ? "closed" : "open";
  if (!t.ended) return "open";
  if (t.endedAtMs === null) return "unknown";
  return t.endedAtMs <= toMs ? "closed" : "open";
}
