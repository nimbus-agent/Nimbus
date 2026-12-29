// What Prometheus is asked, and what its answers say. Pure; an answer of another shape is null, never an
// empty list, so a sign-in page cannot look like "nothing fires".

import { isRecord, parseJsonObject } from "../util/json-object.ts";
import { type AlertSeries, alertKeyHash } from "./monitoring/alert-episodes.ts";
import { alertKeyOf, commonSummary } from "./monitoring/alert-labels.ts";

/**
 * How many instances of each alert fired. `max_over_time` looks back over the whole minute of a step: without
 * it an alert shorter than a minute can fall between two steps. The label name is checked by `[monitoring]`.
 */
export function firingQuery(serviceLabel: string): string {
  return `count by (alertname, severity, environment, env, ${serviceLabel}) (max_over_time(ALERTS{alertstate="firing",severity!="none"}[1m]))`;
}

function dataOf(text: string): Record<string, unknown> | null {
  const body = parseJsonObject(text);
  return body?.["status"] === "success" && isRecord(body["data"]) ? body["data"] : null;
}

/** `[seconds, "number"]`, as Prometheus writes a sample. */
function sampleOf(raw: unknown): readonly [number, number] | null {
  if (!Array.isArray(raw)) return null;
  const [seconds, value] = raw as unknown[];
  if (typeof seconds !== "number" || typeof value !== "string") return null;
  const n = Number(value);
  return Number.isFinite(seconds) && Number.isFinite(n) ? [Math.round(seconds * 1000), n] : null;
}

/** The server's clock in epoch ms, from the answer to `time()`. */
export function parseServerTime(text: string): number | null {
  const data = dataOf(text);
  if (data?.["resultType"] !== "scalar") return null;
  const sample = sampleOf(data["result"]);
  return sample === null || sample[1] <= 0 ? null : Math.round(sample[1] * 1000);
}

function seriesOf(raw: unknown, serviceLabel: string): AlertSeries | null {
  if (!isRecord(raw) || !isRecord(raw["metric"]) || !Array.isArray(raw["values"])) return null;
  const points: (readonly [number, number])[] = [];
  for (const value of raw["values"] as unknown[]) {
    const sample = sampleOf(value);
    if (sample === null) return null;
    points.push(sample);
  }
  return { key: alertKeyOf(raw["metric"], serviceLabel), points };
}

export function parseRange(text: string, serviceLabel: string): AlertSeries[] | null {
  const data = dataOf(text);
  if (data?.["resultType"] !== "matrix" || !Array.isArray(data["result"])) return null;
  const out: AlertSeries[] = [];
  for (const raw of data["result"] as unknown[]) {
    const series = seriesOf(raw, serviceLabel);
    if (series === null) return null;
    if (series.key.name !== "") out.push(series);
  }
  return out;
}

/** The summary of each firing alert that has one, by key hash. */
export function parseSummaries(text: string, serviceLabel: string): ReadonlyMap<string, string> {
  const alerts = dataOf(text)?.["alerts"];
  const annotations = new Map<string, unknown[]>();
  for (const raw of Array.isArray(alerts) ? (alerts as unknown[]) : []) {
    if (!isRecord(raw) || raw["state"] !== "firing" || !isRecord(raw["labels"])) continue;
    const hash = alertKeyHash(alertKeyOf(raw["labels"], serviceLabel));
    const known = annotations.get(hash) ?? [];
    annotations.set(hash, known);
    known.push(raw["annotations"]);
  }
  const out = new Map<string, string>();
  for (const [hash, all] of annotations) {
    const line = commonSummary(all);
    if (line !== undefined) out.set(hash, line);
  }
  return out;
}
