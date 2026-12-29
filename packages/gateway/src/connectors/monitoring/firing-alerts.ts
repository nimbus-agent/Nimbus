// A list of what fires at this moment, with the beginning of each instance, as Alertmanager's
// `GET /api/v2/alerts` gives it and Grafana does for its own alerts. Pure.

import { isRecord } from "../../util/json-object.ts";
import { type AlertSeries, alertKeyHash, type MuteState } from "./alert-episodes.ts";
import { alertKeyOf, commonSummary } from "./alert-labels.ts";
import { isSuppressed, isUnprocessed } from "./alert-mutes.ts";

export type FiringAlert = {
  readonly keyHash: string;
  /** When the first of its instances began; the first moment known of when the tool does not say. */
  readonly sinceMs: number;
  readonly sinceKnown: boolean;
  readonly series: AlertSeries;
  readonly summary: string | undefined;
  readonly muted: MuteState;
};

type Instance = {
  readonly labels: Readonly<Record<string, unknown>>;
  readonly annotations: unknown;
  readonly status: Readonly<Record<string, unknown>>;
  readonly startsAtMs: number;
};

function instanceOf(raw: unknown): Instance | null {
  if (!isRecord(raw)) return null;
  const { labels, annotations, status, startsAt } = raw;
  if (!isRecord(labels) || !isRecord(status) || typeof status["state"] !== "string") return null;
  const startsAtMs = typeof startsAt === "string" ? Date.parse(startsAt) : Number.NaN;
  // An empty time is written as the year 1.
  return startsAtMs > 0 ? { labels, annotations, status, startsAtMs } : null;
}

function instancesOf(text: string): Instance[] | null {
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  const all = (list as unknown[]).map(instanceOf).filter((i) => i !== null);
  return all.length === list.length ? all : null;
}

function alertOf(
  keyHash: string,
  key: AlertSeries["key"],
  instances: readonly Instance[],
  nowMs: number,
): FiringAlert {
  const count = instances.length;
  const sinceMs = instances.reduce((min, i) => Math.min(min, i.startsAtMs), nowMs);
  const now = [nowMs, count] as const;
  return {
    keyHash,
    sinceMs,
    sinceKnown: true,
    series: { key, points: sinceMs < nowMs ? [[sinceMs, count], now] : [now], unbroken: true },
    summary: commonSummary(instances.map((i) => i.annotations)),
    muted: instances.every((i) => isSuppressed(i.status)) ? "yes" : "no",
  };
}

/** One entry per alert, however many instances it has; null when the answer is something else, even in part. */
export function parseFiringAlerts(
  text: string,
  serviceLabel: string,
  nowMs: number,
): FiringAlert[] | null {
  const byKey = new Map<string, { key: AlertSeries["key"]; instances: Instance[] }>();
  const all = instancesOf(text);
  if (all === null) return null;
  for (const instance of all) {
    const key = alertKeyOf(instance.labels, serviceLabel);
    const silent = key.name === "" || key.severity.toLowerCase() === "none";
    if (silent || isUnprocessed(instance.status)) continue;
    const hash = alertKeyHash(key);
    const entry = byKey.get(hash) ?? { key, instances: [] };
    byKey.set(hash, entry);
    entry.instances.push(instance);
  }
  return [...byKey].map(([hash, { key, instances }]) => alertOf(hash, key, instances, nowMs));
}
