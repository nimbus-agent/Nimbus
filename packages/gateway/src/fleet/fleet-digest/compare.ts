/** The pure comparison of two brief summaries, and what one pair of briefs supports comparing. */

import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { summarizeBrief } from "../fleet-digest-extractors.ts";
import type { BriefSummary, FleetJobDigest, FleetMetricDelta } from "../fleet-digest-types.ts";
import type { FleetBriefRow } from "../fleet-store.ts";

type Compared = Pick<
  FleetJobDigest,
  "status" | "metrics" | "metricsSuppressed" | "keysAppeared" | "keysResolved"
>;

/**
 * Spec § 6.3: a change withheld by `minDelta` must not read as "nothing happened". Three outcomes,
 * not two — `unchanged_within_threshold` is what tells a reader the threshold was involved.
 */
function digestStatus(changed: boolean, metricsSuppressed: number): Compared["status"] {
  if (changed) return "changed";
  if (metricsSuppressed > 0) return "unchanged_within_threshold";
  return "unchanged";
}

/**
 * Pure comparison of two brief summaries into the diff fields of a `FleetJobDigest`. No I/O, no
 * database — the caller (Task 8) supplies the identity fields (job id, brief ids, timestamps).
 *
 * Four rules, each load-bearing (spec § 6):
 *  1. A key change (appeared/resolved) is NEVER suppressed by `minDelta` — it is not a magnitude.
 *  2. A metric present on only one side is reported as `{ before: null, after: null, delta: null }`
 *     on the missing side, never synthesized into a fabricated `0 -> N` jump — and it is reported
 *     regardless of `minDelta`, since there is no delta to compare against the threshold.
 *  3. A suppressed-by-threshold change must not read as "nothing happened": the status is
 *     `unchanged_within_threshold`, distinct from `unchanged`.
 *  4. `metricsSuppressed` counts every withheld metric UNCONDITIONALLY — not only when the whole
 *     job is otherwise unchanged. A job can have one metric clear the threshold (reported, and
 *     `status: "changed"`) and another withheld below it in the SAME comparison; without a count
 *     that survives the `changed` branch, the withheld metric leaves no trace anywhere in the
 *     digest — neither the markdown nor the JSON says a metric was suppressed at all.
 */
export function compareSummaries(
  before: BriefSummary,
  after: BriefSummary,
  minDelta: number,
): Compared {
  const b = new Set(before.keys);
  const a = new Set(after.keys);
  const keysAppeared = [...a].filter((k) => !b.has(k)).sort(codeUnitCompare);
  const keysResolved = [...b].filter((k) => !a.has(k)).sort(codeUnitCompare);

  const metrics: Record<string, FleetMetricDelta> = {};
  let metricsSuppressed = 0;
  const names = [...new Set([...Object.keys(before.metrics), ...Object.keys(after.metrics)])].sort(
    codeUnitCompare,
  );
  for (const name of names) {
    const bv = before.metrics[name];
    const av = after.metrics[name];
    if (bv === undefined || av === undefined) {
      // Present on one side only: an extractor gained or lost a field. Reporting `0 -> N` would
      // assert movement of exactly the current value, indistinguishable from a real jump from
      // zero, and would fire on every job the first night after any extractor changed (§ 6.1).
      // Reported unconditionally: there is no delta here for `minDelta` to bound.
      metrics[name] = { before: bv ?? null, after: av ?? null, delta: null };
      continue;
    }
    const delta = av - bv;
    if (delta === 0) continue;
    if (Math.abs(delta) < minDelta) {
      metricsSuppressed += 1;
      continue;
    }
    metrics[name] = { before: bv, after: av, delta };
  }

  const changed =
    keysAppeared.length > 0 || keysResolved.length > 0 || Object.keys(metrics).length > 0;
  return {
    // A suppressed metric must not read as "nothing happened": the status names the threshold's
    // involvement so a reader cannot mistake a hidden change for no change.
    status: digestStatus(changed, metricsSuppressed),
    metrics: Object.freeze(metrics),
    metricsSuppressed,
    keysAppeared,
    keysResolved,
  };
}

/** What one brief pair supports — see {@link classifyBriefPair}. */
export type BriefPairOutcome =
  | { readonly kind: "no_brief" }
  | { readonly kind: "first_observation"; readonly current: FleetBriefRow }
  | {
      readonly kind: "agent_changed";
      readonly current: FleetBriefRow;
      readonly predecessor: FleetBriefRow;
    }
  | {
      readonly kind: "not_summarizable";
      readonly current: FleetBriefRow;
      readonly predecessor: FleetBriefRow;
      readonly currentUnreadable: boolean;
      readonly predecessorUnreadable: boolean;
    }
  | {
      readonly kind: "compared";
      readonly current: FleetBriefRow;
      readonly predecessor: FleetBriefRow;
      readonly compared: Compared;
    };

/**
 * The classification BOTH digest walks share — `buildFleetDigest`'s per-job loop and
 * `buildSweepDigest`'s per-subject loop (spec § 5, § 8.1) — decided in one place so the two
 * cannot drift on the ORDER of the checks, which is itself part of the contract (see below).
 */
export function classifyBriefPair(
  pair: {
    readonly current: FleetBriefRow | undefined;
    readonly predecessor: FleetBriefRow | undefined;
  },
  minDelta: number,
): BriefPairOutcome {
  const { current, predecessor } = pair;
  if (current === undefined) return { kind: "no_brief" };
  // One brief only: reporting it as "all new" would fabricate a change against a baseline that
  // never existed (spec § 5).
  if (predecessor === undefined) return { kind: "first_observation", current };
  if (current.agentMethod !== predecessor.agentMethod) {
    // Same name, different agent — the owner repointed it. Both briefs are readable, but their
    // metric namespaces are disjoint, so comparing them would report EVERY metric as one-sided and
    // every key as churn: a wall of movement describing a config edit, not the index. Refused with
    // its own disclosure rather than diffed (spec § 5).
    //
    // Deliberately takes precedence over summarizability: this fires BEFORE either brief is even
    // passed to `summarizeBrief`, so a `current` brief that is both under the new agent AND
    // independently corrupt is absorbed into this disclosure with no separate "also unreadable"
    // signal. That is still correct — the comparison is impossible either way, and "the agent
    // changed" is the more actionable fact for a reader than "also, the new brief doesn't parse".
    return { kind: "agent_changed", current, predecessor };
  }
  const after = summarizeBrief(current.agentMethod, current.findingsJson);
  const before = summarizeBrief(predecessor.agentMethod, predecessor.findingsJson);
  if (after === undefined || before === undefined) {
    // Both sides are checked, and both reported when both fail: a reader responds differently to
    // a broken NEW brief than to a broken OLD one, so the role is part of the disclosure.
    return {
      kind: "not_summarizable",
      current,
      predecessor,
      currentUnreadable: after === undefined,
      predecessorUnreadable: before === undefined,
    };
  }
  return {
    kind: "compared",
    current,
    predecessor,
    compared: compareSummaries(before, after, minDelta),
  };
}
