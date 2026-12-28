import type { Database } from "bun:sqlite";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import { gatewayZone } from "../util/zoned-time.ts";
import { earliestHistoryMs } from "./item-history-at.ts";
import { handoffGaps } from "./oncall-handoff-gaps.ts";
import { correlate, readDeployments, readDue } from "./oncall-handoff-query/deploys-and-due.ts";
import { buildEvents, watchFlags } from "./oncall-handoff-query/events.ts";
import { HANDOFF_KNOWN_CAP, HANDOFF_LIST_CAP } from "./oncall-handoff-query/limits.ts";
import { lastSync, readShiftSection, resolveWindow } from "./oncall-handoff-query/shift-window.ts";
import {
  inScope,
  openAt,
  readHistory,
  readTracked,
  resolveScope,
} from "./oncall-handoff-query/tracked-items.ts";
import type {
  HandoffCounted,
  HandoffFreshness,
  HandoffGap,
  HandoffOpenItem,
  OncallHandoffOptions,
  OncallHandoffResult,
} from "./oncall-handoff-query/types.ts";

export {
  HANDOFF_DEFAULT_WINDOW_MS,
  HANDOFF_DUE_HORIZON_MS,
  HANDOFF_KNOWN_CAP,
  HANDOFF_LIST_CAP,
  HANDOFF_MAX_SHIFT_WINDOW_MS,
  HANDOFF_MAX_WINDOW_MS,
  HANDOFF_SHIFT_CAP,
} from "./oncall-handoff-query/limits.ts";
export { handoffServiceIds } from "./oncall-handoff-query/tracked-items.ts";
export type {
  HandoffCounted,
  HandoffDeployCorrelation,
  HandoffDeployment,
  HandoffDueItem,
  HandoffEvent,
  HandoffEventKind,
  HandoffFreshness,
  HandoffGap,
  HandoffOpenItem,
  HandoffServiceBinding,
  HandoffShift,
  HandoffShiftSection,
  HandoffSource,
  HandoffWatchItem,
  HandoffWatchReason,
  HandoffWindow,
  HandoffWindowBasis,
  OncallHandoffOptions,
  OncallHandoffResult,
} from "./oncall-handoff-query/types.ts";

function capped<T>(all: readonly T[]): HandoffCounted<T> {
  return { items: all.slice(0, HANDOFF_LIST_CAP), total: all.length };
}

export function queryOncallHandoff(db: Database, opts: OncallHandoffOptions): OncallHandoffResult {
  const configs = opts.serviceConfigs ?? [];
  const zone = opts.zone ?? gatewayZone();
  const scope = resolveScope(opts.service, configs);
  const { section: shift, hasRows } = readShiftSection(opts, db, configs, opts.service);
  // A service the shift lookup could not match must not hide the owner's own shift: look again without it.
  const wholeShift =
    opts.service === undefined || shift.status !== "no_match"
      ? shift
      : readShiftSection(opts, db, configs, undefined).section;
  const window = resolveWindow(opts, wholeShift.mine, hasRows);

  const gaps: HandoffGap[] = [];
  if (scope === "no_match") {
    return {
      status: "no_match",
      asOfMs: opts.nowMs,
      window,
      service: opts.service ?? null,
      known: configs
        .map((c) => c.serviceId)
        .sort(codeUnitCompare)
        .slice(0, HANDOFF_KNOWN_CAP),
      shift,
      events: { items: [], total: 0 },
      deployments: { items: [], total: 0 },
      stillOpen: { items: [], total: 0 },
      watch: {
        flagged: { items: [], total: 0 },
        deploysWithIncidents: { items: [], total: 0 },
        due: { items: [], total: 0 },
      },
      freshness: [],
      historyStartsMs: null,
      gaps: [],
    };
  }

  const atNow = window.toMs >= opts.nowMs - 60_000;
  const tracked = [...readTracked(db, "pagerduty"), ...readTracked(db, "jsm")];
  const byId = new Map(tracked.map((t) => [t.itemId, t]));
  const history = readHistory(db, window.fromMs);
  const { events, byItem } = buildEvents(byId, history, window, scope);

  const openStates = tracked
    .filter((t) => inScope(t, scope))
    .map((t) => ({ t, state: openAt(t, window.toMs, atNow) }));
  const stillOpen = openStates
    .filter((s) => s.state === "open")
    .map((s) => s.t)
    .sort(
      (a, b) =>
        (a.openedAtMs ?? Number.POSITIVE_INFINITY) - (b.openedAtMs ?? Number.POSITIVE_INFINITY) ||
        codeUnitCompare(a.itemId, b.itemId),
    )
    .map(
      (t): HandoffOpenItem => ({
        source: t.source,
        itemId: t.itemId,
        title: t.title,
        url: t.url,
        status: t.status,
        severity: t.severity,
        openedAtMs: t.openedAtMs,
        acknowledged: t.acknowledged,
      }),
    );
  const unknownOpen = openStates.filter((s) => s.state === "unknown").length;

  const { all: deployments, anyIndexed: anyDeployments } = readDeployments(db, window, scope);
  const flagged = watchFlags(byId, byItem, window);
  const deployHits = correlate(
    deployments,
    tracked.filter((t) => inScope(t, scope)),
    configs,
    window,
    atNow,
  );
  const { due, snapshotRows } = readDue(db, window, zone);

  const historyStartsMs = earliestHistoryMs(db, ["pagerduty", "jira"]);
  const freshness: HandoffFreshness[] = [
    { source: "pagerduty", lastSyncMs: lastSync(db, "pagerduty") },
    { source: "jira", lastSyncMs: lastSync(db, "jira") },
  ];

  gaps.push(
    ...handoffGaps({
      trackedCount: tracked.length,
      historyStartsMs,
      window,
      hasShiftRows: hasRows,
      mine: wholeShift.mine,
      anyDeployments,
      bindingCount: configs.length,
      snapshotRows,
      atNow,
      unknownOpen,
      serviceFiltered: opts.service !== undefined,
      listLengths: [events.length, stillOpen.length, deployments.length],
      listCap: HANDOFF_LIST_CAP,
    }),
  );
  return {
    status: "ok",
    asOfMs: opts.nowMs,
    window,
    service: opts.service ?? null,
    known: [],
    shift: wholeShift,
    events: capped(events),
    deployments: capped(deployments),
    stillOpen: capped(stillOpen),
    watch: {
      flagged: capped(flagged),
      deploysWithIncidents: capped(deployHits),
      due: capped(due),
    },
    freshness,
    historyStartsMs,
    gaps,
  };
}
