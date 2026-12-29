import { isRecord } from "../../lib/json-object.ts";
import { safeText, stamp } from "./safe";

/** What a finding says, in words: a headline and a line of figures. */
export interface FindingText {
  readonly headline: string;
  readonly figures: string;
}

const HOUR_MS = 3_600_000;

function num(detail: Record<string, unknown>, key: string): number | null {
  const v = detail[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function gap(ms: number): string {
  if (ms % (24 * HOUR_MS) === 0) return `${String(ms / (24 * HOUR_MS))} d`;
  if (ms % HOUR_MS === 0) return `${String(ms / HOUR_MS)} h`;
  return `${String(Math.round(ms / 60_000))} min`;
}

/** Each anomaly series the gateway scores (`incident/`), by the start of its key. A sync
 * finding opens for an unusually low value too, an `index:` one only for a high one. */
const SERIES: readonly { prefix: string; headline: string; unit: string }[] = [
  { prefix: "sync:duration_ms:", headline: "a sync took an unusual time", unit: "ms" },
  {
    prefix: "sync:items_upserted:",
    headline: "a sync saved an unusual number of items",
    unit: "items",
  },
  { prefix: "index:errors:", headline: "more new errors than usual", unit: "in an hour" },
  { prefix: "index:alerts:", headline: "more new alerts than usual", unit: "in an hour" },
  { prefix: "index:ci_failed:", headline: "more failed CI runs than usual", unit: "in an hour" },
];

/** A detail this page does not know, as `key: value` text in key order; nested values are not expanded. */
export function detailText(detail: unknown): string {
  if (!isRecord(detail)) return "";
  return Object.keys(detail)
    .sort((a, b) => (a < b ? -1 : Number(a > b)))
    .map((k) => {
      const v = detail[k];
      const shown = v === null || typeof v !== "object" ? String(v) : "(not shown)";
      return `${safeText(k, 40)}: ${safeText(shown, 120)}`;
    })
    .join(", ");
}

function anomalyFigures(detail: Record<string, unknown>, unit: string): string {
  const value = num(detail, "value");
  const mean = num(detail, "mean");
  const samples = num(detail, "samples");
  const at = num(detail, "bucketStartMs") ?? num(detail, "atMs");
  return [
    value === null ? null : `${String(value)} ${unit}`,
    mean === null ? null : `usually about ${String(mean)}`,
    samples === null ? null : `compared with the ${String(samples)} syncs before it`,
    at === null ? null : `at ${stamp(at)}`,
  ]
    .filter((x) => x !== null)
    .join(", ");
}

function radarFigures(detail: Record<string, unknown>): string {
  const last = num(detail, "lastAtMs");
  const max = num(detail, "maxGapMs");
  return [
    last === null ? "none seen so far" : `last seen ${stamp(last)}`,
    max === null ? null : `expected at least every ${gap(max)}`,
  ]
    .filter((x) => x !== null)
    .join(", ");
}

export function findingText(f: {
  readonly kind: string;
  readonly key: string;
  readonly service: string | null;
  readonly detail: unknown;
}): FindingText {
  const service = safeText(f.service ?? "no service", 80);
  const detail = isRecord(f.detail) ? f.detail : {};
  if (f.kind === "radar") {
    return {
      headline: `${service}: an expected event is missing (${safeText(f.key, 120)})`,
      figures: radarFigures(detail),
    };
  }
  const series = f.kind === "anomaly" ? SERIES.find((s) => f.key.startsWith(s.prefix)) : undefined;
  if (series !== undefined) {
    return {
      headline: `${service}: ${series.headline}`,
      figures: anomalyFigures(detail, series.unit),
    };
  }
  return {
    headline: `${service}: ${safeText(f.kind, 20)} ${safeText(f.key, 120)}`,
    figures: detailText(f.detail),
  };
}
