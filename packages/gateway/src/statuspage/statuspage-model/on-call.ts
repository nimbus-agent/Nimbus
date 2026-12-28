/** Who is on call now and next, merged across the on-call sources. */

import type { Database } from "bun:sqlite";
import {
  type OncallNowResult,
  type OncallShiftView,
  queryOncallNow,
} from "../../index/oncall-now-query.ts";
import type { ServiceConfig } from "../../metrics/dora-config.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { personName, publicName } from "./public-text.ts";
import type {
  SourceId,
  StatuspageModel,
  StatuspageOnCallSource,
  StatuspageOptions,
  StatuspageShift,
} from "./types.ts";

export const STATUSPAGE_MAX_NEXT_SHIFTS = 10;

function toShift(s: OncallShiftView): StatuspageShift {
  return {
    source: s.source,
    name: personName(s.userName),
    schedule: publicName(s.scheduleName),
    policy: publicName(s.policyName),
    level: s.level,
    startMs: s.startMs,
    endMs: s.endMs,
  };
}

function dedupe(list: StatuspageShift[]): StatuspageShift[] {
  const seen = new Set<string>();
  return list.filter((s) => {
    const k = JSON.stringify([s.source, s.schedule, s.policy, s.level, s.name, s.startMs, s.endMs]);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function mergeSources(results: readonly OncallNowResult[]): StatuspageOnCallSource[] {
  const by = new Map<SourceId, StatuspageOnCallSource>();
  for (const r of results) {
    for (const a of r.sources) {
      const prev = by.get(a.source);
      if (prev === undefined) {
        by.set(a.source, { source: a.source, oldestFetchedMs: a.oldestFetchedMs, stale: a.stale });
        continue;
      }
      const oldest =
        prev.oldestFetchedMs === null || a.oldestFetchedMs === null
          ? null
          : Math.min(prev.oldestFetchedMs, a.oldestFetchedMs);
      by.set(a.source, { source: a.source, oldestFetchedMs: oldest, stale: prev.stale || a.stale });
    }
  }
  return [...by.values()].sort((a, b) => codeUnitCompare(a.source, b.source));
}

export function gatherOnCall(
  db: Database,
  opts: StatuspageOptions,
  chosen: readonly ServiceConfig[],
  scoped: boolean,
  gaps: string[],
): StatuspageModel["onCall"] {
  const bindings = [...opts.serviceConfigs.values()].map((c) => ({
    serviceId: c.serviceId,
    pagerdutyServices: c.pagerdutyServices,
  }));
  const results: OncallNowResult[] = [];
  if (scoped) {
    for (const c of chosen) {
      const r = queryOncallNow(db, {
        nowMs: opts.nowMs,
        term: c.serviceId,
        serviceConfigs: bindings,
      });
      if (r.status === "no_match")
        gaps.push(`No on-call schedule is mapped to service "${c.serviceId}".`);
      else results.push(r);
    }
  } else {
    results.push(queryOncallNow(db, { nowMs: opts.nowMs, serviceConfigs: bindings }));
  }
  const shifts = dedupe(results.flatMap((r) => r.shifts.map(toShift)));
  const next = dedupe(results.flatMap((r) => r.next.map(toShift))).slice(
    0,
    STATUSPAGE_MAX_NEXT_SHIFTS,
  );
  let status: StatuspageModel["onCall"]["status"];
  if (results.length === 0) status = "no_match";
  else if (results.some((r) => r.status === "no_data")) status = "no_data";
  else status = shifts.length > 0 ? "ok" : "none_on_call";
  return { status, shifts, next, sources: mergeSources(results) };
}
