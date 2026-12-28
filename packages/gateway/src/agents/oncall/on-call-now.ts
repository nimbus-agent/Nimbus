import type { Database } from "bun:sqlite";

import {
  type OncallNowResult,
  type OncallShiftView,
  queryOncallNow,
} from "../../index/oncall-now-query.ts";
import type { OncallNowShift, OncallOnCallNow } from "../_lib/oncall-types.ts";

const ONCALL_NEXT_CAP = 3;

function toNowShift(s: OncallShiftView): OncallNowShift {
  return {
    userName: s.userName,
    scheduleName: s.scheduleName,
    policyName: s.policyName,
    level: s.level,
    endMs: s.endMs,
    isMe: s.isMe,
    source: s.source,
  };
}

/** Reduces the reader's result to what the brief carries; null when there is no service id to look up. */
export function onCallNowFor(
  db: Database,
  nowMs: number,
  pagerdutyServiceId: string | null,
): OncallOnCallNow | null {
  if (pagerdutyServiceId === null) return null;
  const r: OncallNowResult = queryOncallNow(db, { nowMs, pagerdutyServiceId });
  return {
    status: r.status,
    asOfMs: r.asOfMs,
    shifts: r.shifts.map(toNowShift),
    next: r.next.slice(0, ONCALL_NEXT_CAP).map(toNowShift),
    sources: r.sources,
    gaps: r.gaps,
  };
}
