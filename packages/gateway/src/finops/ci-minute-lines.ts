// What the CI job sources share (Phase 7): reading the UTC day a job ended, and turning many jobs into
// priced cost lines. Pure (static D48).
import { type CostLine, costLineGrainHash, tagOf } from "./cost-line.ts";
import { COST_RATE_KEY_TAG, type CostRates, pricedFields, rateForKey } from "./cost-rate-price.ts";

/** The UTC day of an ISO date-time with a zone, or null. */
export function zonedDay(v: unknown): string | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(v))
    return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
}

/** One job's line, unpriced, and how long it ran in the source's own unit. */
export interface TimedLine {
  readonly line: CostLine;
  readonly duration: number;
}

/**
 * One line per (day, grain): durations are summed unrounded and only then turned into minutes
 * (`perMinute` source units each), priced once by the line's rate key.
 */
export function priceTimedLines(
  jobs: Iterable<TimedLine>,
  perMinute: number,
  rates: CostRates,
): CostLine[] {
  const merged = new Map<string, TimedLine>();
  for (const { line, duration } of jobs) {
    const key = `${line.chargeDay}|${costLineGrainHash(line)}`;
    const prior = merged.get(key);
    merged.set(key, {
      line: prior?.line ?? line,
      duration: (prior?.duration ?? 0) + duration,
    });
  }
  return [...merged.values()].map(({ line, duration }): CostLine => {
    const minutes = duration / perMinute;
    const key = tagOf(line.tags, COST_RATE_KEY_TAG) ?? "";
    return { ...line, ...pricedFields(minutes, rateForKey(rates, key)), consumedQuantity: minutes };
  });
}
