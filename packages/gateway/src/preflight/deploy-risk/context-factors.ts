/** The factors about the deploy's circumstances: change velocity, on-call coverage and time of week. */

import { effectivePreflightRiskZone, RISK_DAYS } from "../../config/preflight-risk-toml.ts";
import { queryOncallNow } from "../../index/oncall-now-query.ts";
import { deploymentFrequency } from "../../metrics/dora.ts";
import { counted } from "../../string/counted.ts";
import { wallOfInstant } from "../../util/zoned-time.ts";
import {
  DAY_MS,
  known,
  type RiskFactor,
  type RiskInputs,
  type ScoringRow,
  unknown,
} from "./scoring.ts";

/** The baseline is the 28 days before the last week; fewer than this many deploys in it is "not enough history". */
export const RISK_BASELINE_MIN_SAMPLE = 3;
const BASELINE_DAYS = 28;
const BASELINE_FLOOR_PER_DAY = 0.5;

// ---------------------------------------------------------------------------
// change_velocity
// ---------------------------------------------------------------------------

export function changeVelocityFactor(inputs: RiskInputs): RiskFactor {
  const { db, cfg, nowMs } = inputs;
  const d1 = deploymentFrequency(db, cfg, nowMs, DAY_MS);
  const d7 = deploymentFrequency(db, cfg, nowMs, 7 * DAY_MS);
  const d35 = deploymentFrequency(db, cfg, nowMs, (7 + BASELINE_DAYS) * DAY_MS);
  if (d35.value === null) {
    return unknown(
      "change_velocity",
      `no deployment history to compare against (${d35.gap ?? "no data"})`,
    );
  }
  const prior = d35.sample - d7.sample;
  if (prior < RISK_BASELINE_MIN_SAMPLE) {
    return unknown(
      "change_velocity",
      `only ${counted(prior, "deployment")} in the ${String(BASELINE_DAYS)} days before the last week, not enough history for a baseline (${String(d1.sample)} in 24h, ${String(d7.sample)} in 7d)`,
    );
  }
  const baselineDay = Math.max(prior / BASELINE_DAYS, BASELINE_FLOOR_PER_DAY);
  const ratio24 = d1.sample / baselineDay;
  const ratio7 = d7.sample / (7 * baselineDay);
  const facts = `${String(d1.sample)} in 24h and ${String(d7.sample)} in 7d against a baseline of ${(prior / BASELINE_DAYS).toFixed(2)} a day`;
  let row: ScoringRow = "velocity_normal";
  if (d1.sample >= 4 && ratio24 >= 4) row = "velocity_burst_high";
  else if ((d1.sample >= 2 && ratio24 >= 2) || (d7.sample >= 6 && ratio7 >= 2)) {
    row = "velocity_burst_elevated";
  }
  // A bound CI provider the index cannot judge hides some deploys, so a "normal" count is a lower bound.
  const blind = [d1, d7, d35].some((d) => d.gap === "ci_not_evaluable");
  if (row === "velocity_normal" && blind) {
    return unknown(
      "change_velocity",
      `${facts}, but a bound CI provider cannot be judged from the index, so the count may be low`,
    );
  }
  return known("change_velocity", row, facts);
}

// ---------------------------------------------------------------------------
// oncall_coverage
// ---------------------------------------------------------------------------

export function oncallCoverageFactor(inputs: RiskInputs): RiskFactor {
  const { db, cfg, nowMs } = inputs;
  if (cfg.pagerdutyServices.length === 0) {
    return unknown(
      "oncall_coverage",
      "no PagerDuty service is bound to this service, so on-call shifts cannot be matched to it",
    );
  }
  let covered = 0;
  let uncovered = 0;
  let unmatched = 0;
  let unreliable = false;
  for (const id of cfg.pagerdutyServices) {
    const r = queryOncallNow(db, { nowMs, pagerdutyServiceId: id });
    if (r.sources.some((s) => s.stale) || r.gaps.length > 0) unreliable = true;
    if (r.status === "ok") covered += 1;
    else if (r.status === "none_on_call") uncovered += 1;
    else unmatched += 1;
  }
  if (covered > 0 && !unreliable) {
    return known(
      "oncall_coverage",
      "oncall_covered",
      "someone is on call now (from the indexed shifts)",
    );
  }
  if (covered === 0 && uncovered > 0 && unmatched === 0 && !unreliable) {
    return known(
      "oncall_coverage",
      "oncall_uncovered",
      `the indexed shifts show nobody on call now for ${cfg.pagerdutyServices.join(", ")}`,
    );
  }
  const why = unreliable
    ? "the shift data is stale or its service map is incomplete"
    : "no indexed shift matches the bound PagerDuty service(s), or no shift data is indexed";
  return unknown("oncall_coverage", `${why}, so coverage is unknown (not the same as uncovered)`);
}

// ---------------------------------------------------------------------------
// time_of_week
// ---------------------------------------------------------------------------

export function timeOfWeekFactor(inputs: RiskInputs): RiskFactor {
  const { riskConfig, nowMs } = inputs;
  const zone = effectivePreflightRiskZone(riskConfig);
  const wall = wallOfInstant(nowMs, zone);
  if (wall === undefined) {
    return unknown("time_of_week", `the local time in ${zone} could not be computed`);
  }
  const day = new Date(Date.UTC(wall.y, wall.mo - 1, wall.d)).getUTCDay();
  const minute = wall.h * 60 + wall.mi;
  const pad = (n: number): string => String(n).padStart(2, "0");
  const when = `${RISK_DAYS[day] as string} ${pad(wall.h)}:${pad(wall.mi)} in ${zone}`;
  if (riskConfig.quietDays.includes(day)) {
    return known(
      "time_of_week",
      "time_quiet",
      `${when} is a quiet day (${RISK_DAYS[day] as string})`,
    );
  }
  const window = riskConfig.quietHours.find(
    (w) => w.day === day && minute >= w.startMinute && minute < w.endMinute,
  );
  if (window !== undefined) {
    return known(
      "time_of_week",
      "time_quiet",
      `${when} is inside the quiet window ${window.label}`,
    );
  }
  return known("time_of_week", "time_normal", `${when} is outside the quiet days and windows`);
}
