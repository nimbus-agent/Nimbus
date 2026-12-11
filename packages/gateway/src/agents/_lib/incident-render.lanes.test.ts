import { describe, expect, test } from "bun:test";
import { buildRecord } from "../../incident/__fixtures__/record-builder.ts";
import type { CascadeGroup, CascadeMember } from "../../incident/cascade.ts";
import type { CascadeInfo } from "../../incident/cascade-read.ts";
import type {
  ChangeLane,
  ConcurrentLane,
  DataTestView,
  HistoryLane,
  OnCallLane,
  OnCallPerson,
  PriorLane,
  PriorView,
  TriggerBlock,
} from "../../incident/incident-record-types.ts";
import type { Timeline } from "../../incident/timeline.ts";
import {
  changeLines,
  concurrentLines,
  dbtTestLine,
  historyLines,
  onCallLines,
  priorLines,
  renderCascadeSection,
  renderIncidentFreshness,
  renderTimeline,
  serviceLines,
  summaryLines,
  utcSecondsLabel,
} from "./incident-render.ts";

const T = Date.parse("2026-11-10T12:00:00.000Z");
const trigger = (over: Partial<TriggerBlock>): TriggerBlock => ({
  ...buildRecord().trigger,
  ...over,
});

describe("summaryLines", () => {
  test("an unreported severity and a missing open time say so", () => {
    const lines = summaryLines(
      trigger({
        severity: null,
        opened: { ms: null, basis: "none" },
        firstObservedMs: T,
        assigneeCount: 2,
        slaStatus: "breached",
      }),
    );
    expect(lines).toContain("- Severity: not reported");
    expect(lines).toContain("- Opened: not recorded by the source");
    expect(lines).toContain("- First observed by Nimbus: 2026-11-10 12:00 UTC (observed)");
    expect(lines).toContain("- Assigned: 2");
    expect(lines).toContain("- SLA status: breached");
  });

  test("a closed trigger without a close time says the time was not recorded", () => {
    const lines = summaryLines(trigger({ status: "closed" }));
    expect(lines).toContain("- Closed: closed, time not recorded");
  });

  test("a raw severity that differs from the normalised one is shown as reported", () => {
    const lines = summaryLines(trigger({ severity: "p1", severityRaw: "Sev-1" }));
    expect(lines).toContain("- Severity: p1 (as reported: Sev-1)");
  });
});

describe("serviceLines", () => {
  test("a bound record without a via falls back to the generic wording", () => {
    const r = buildRecord({ boundService: "pay" });
    const lines = serviceLines({ ...r, binding: { ...r.binding, via: null } });
    expect(lines).toEqual(["- Bound to `pay` (through a binding)"]);
  });

  test("an unbound record without a reason says unknown", () => {
    const r = buildRecord();
    const lines = serviceLines({ ...r, binding: { ...r.binding, unboundReason: null } });
    expect(lines).toEqual(["- Not bound to a configured service (unknown)."]);
  });
});

describe("changeLines", () => {
  const base: ChangeLane = {
    skipped: null,
    deployment: null,
    graphCorrelated: null,
    pr: null,
    ci: null,
  };

  test("skipped lanes name why", () => {
    expect(changeLines({ ...base, skipped: "unbound" })).toEqual(["_Skipped: no bound service._"]);
    expect(changeLines({ ...base, skipped: "no_open_time" })).toEqual(["_Skipped: no open time._"]);
  });

  test("no deployment reads as no candidate, and a PR without stats or merge time drops them", () => {
    const lines = changeLines({
      ...base,
      pr: {
        id: "p",
        title: "A change",
        url: null,
        service: "github",
        mergedAtMs: null,
        additions: null,
        deletions: null,
        changedFiles: null,
        rule: "graph:deployed+merged_as",
      },
      ci: {
        id: "c",
        title: "Run",
        url: null,
        service: "github_actions",
        conclusion: null,
        atMs: T,
        rule: "graph:built_by",
      },
    });
    expect(lines[0]).toBe("_No change candidate within the window._");
    expect(lines[1]).toContain("- Pull request: A change (rule: graph:deployed+merged_as)");
    expect(lines[1]).not.toContain(", merged ");
    expect(lines[2]).toContain("no conclusion recorded");
  });

  test("a PR with only some counts fills the missing ones with zero; a negative graph link is stated", () => {
    const pr = {
      id: "p",
      title: "A change",
      url: null,
      service: "github",
      mergedAtMs: T,
      additions: 5,
      deletions: null,
      changedFiles: null,
      rule: "graph:deployed+merged_as",
    } as const;
    const lines = changeLines({
      ...base,
      deployment: {
        id: "d",
        title: "Deploy",
        url: null,
        provider: "gh",
        environment: "prod",
        sha: "abcdef0123456789",
        ref: "main",
        startedAtMs: T,
        finishedAtMs: null,
        conclusion: "success",
        minutesBeforeOpen: 4,
        rule: "last_deployment_before_open",
      },
      graphCorrelated: false,
      pr,
    });
    expect(lines[1]).toContain("no graph link between this deployment and the alert");
    expect(lines[2]).toContain("merged 2026-11-10 12:00 UTC (+5 -0, 0 files)");
  });
});

describe("priorLines", () => {
  const view = (over: Partial<PriorView>): PriorView => ({
    id: "i",
    service: "pay",
    type: "incident",
    title: "Earlier",
    url: null,
    openedAtMs: null,
    status: "open",
    closedAtMs: null,
    closedBasis: "none",
    actions: 0,
    rule: "same_service_prior",
    ...over,
  });

  test("skipped, empty and size-emptied lanes", () => {
    const empty: PriorLane = { skipped: null, total: 0, incidents: [] };
    expect(priorLines({ ...empty, skipped: "unbound" })).toEqual(["_Skipped: no bound service._"]);
    expect(priorLines(empty)).toEqual(["_No earlier incident on this service._"]);
    expect(priorLines({ ...empty, total: 4 })[0]).toContain("4 found; none shown");
  });

  test("open, closed-without-time and closed-with-time rows, plural actions and a remainder", () => {
    const lines = priorLines({
      skipped: null,
      total: 5,
      incidents: [
        view({ openedAtMs: null, actions: 2 }),
        view({ openedAtMs: T, status: "closed", closedAtMs: null }),
        view({ openedAtMs: T, status: "closed", closedAtMs: T, closedBasis: "provider" }),
        view({ openedAtMs: T, actions: 1 }),
      ],
    });
    expect(lines[0]).toContain("opened at an unknown time, open, 2 Nimbus actions run on it");
    expect(lines[1]).toContain(", closed, time not recorded");
    expect(lines[2]).toContain("closed 2026-11-10 12:00 UTC (provider)");
    expect(lines[3]).toContain("1 Nimbus action run on it");
    expect(lines[4]).toBe("_and 1 more_");
  });
});

describe("onCallLines", () => {
  const person = (over: Partial<OnCallPerson>): OnCallPerson => ({
    userName: null,
    scheduleName: null,
    level: null,
    startMs: null,
    endMs: null,
    isMe: false,
    ...over,
  });
  const lane = (over: Partial<OnCallLane>): OnCallLane => ({
    status: "ok",
    resolvedVia: null,
    youAreOnCall: null,
    current: [],
    next: [],
    rule: "on_call_now",
    ...over,
  });

  test("skipped lane", () => {
    expect(onCallLines(lane({ status: "skipped" }))).toEqual([
      "_Not looked up: no bound service._",
    ]);
  });

  test("nobody on call lists who is next", () => {
    const lines = onCallLines(
      lane({ status: "none_on_call", next: [person({ userName: "Dana", endMs: T })] }),
    );
    expect(lines[0]).toContain("Nobody is on call now");
    expect(lines[1]).toBe("- Next: Dana until 2026-11-10 12:00 UTC");
  });

  test("ok lane names anonymous, self and scheduled people and how the service matched", () => {
    const lines = onCallLines(
      lane({
        resolvedVia: "service_id",
        current: [person({}), person({ userName: "Sam", isMe: true, scheduleName: "Primary" })],
      }),
    );
    expect(lines).toEqual([
      "- On call: someone",
      "- On call: Sam (you) on Primary",
      "_Matched by service_id (rule: on_call_now)._",
    ]);
  });
});

describe("concurrentLines", () => {
  test("skipped, empty and size-emptied lanes", () => {
    const empty: ConcurrentLane = { skipped: null, total: 0, records: [] };
    expect(concurrentLines({ ...empty, skipped: "no_open_time" })).toEqual([
      "_Skipped: no open time._",
    ]);
    expect(concurrentLines(empty)).toEqual(["_No other open record within 30 minutes._"]);
    expect(concurrentLines({ ...empty, total: 2 })[0]).toContain("2 found; none shown");
  });

  test("unbound and severity-less rows, plus the remainder", () => {
    const lines = concurrentLines({
      skipped: null,
      total: 3,
      records: [
        {
          recordId: "r1",
          triggerItemId: "t1",
          source: "sentry",
          severity: null,
          service: null,
          openedAtMs: T,
          rule: "concurrent_30m",
        },
        {
          recordId: "r2",
          triggerItemId: "t2",
          source: "pagerduty",
          severity: "p2",
          service: "pay",
          openedAtMs: T,
          rule: "concurrent_30m",
        },
      ],
    });
    expect(lines[0]).toBe(
      "- `r1` sentry, unbound, opened 2026-11-10 12:00 UTC (rule: concurrent_30m)",
    );
    expect(lines[1]).toContain("`r2` pagerduty p2, pay,");
    expect(lines[2]).toBe("_and 1 more_");
  });
});

describe("historyLines", () => {
  test("empty, null ends and truncation", () => {
    const empty: HistoryLane = { startsMs: null, total: 0, truncated: 0, rows: [] };
    expect(historyLines(empty)).toEqual(["_No recorded state change._"]);
    const lines = historyLines({
      ...empty,
      total: 3,
      truncated: 2,
      rows: [{ key: "status", from: null, to: "closed", observedAtMs: T, sourceAtMs: null }],
    });
    expect(lines[0]).toBe("- 2026-11-10 12:00 UTC: status (none) -> closed (observed)");
    expect(lines[1]).toBe("_and 2 more_");
    const back = historyLines({
      ...empty,
      rows: [{ key: "status", from: "open", to: null, observedAtMs: T, sourceAtMs: null }],
    });
    expect(back[0]).toContain("open -> (none)");
  });
});

describe("dbtTestLine", () => {
  const test1: DataTestView = {
    id: "t",
    title: "not_null",
    url: null,
    status: "fail",
    failures: 7,
    runId: 1,
    atMs: T,
    model: "orders",
    via: "monitored",
    rule: "data:dbt_test",
  };

  test("monitored with a failure count, and an upstream test without one", () => {
    expect(dbtTestLine(test1)).toContain("fail, 7 failing, on `orders`");
    const up = dbtTestLine({ ...test1, failures: null, via: "lineage" });
    expect(up).toContain("fail, on an upstream model, `orders`");
    expect(up).not.toContain("failing");
  });
});

describe("renderIncidentFreshness", () => {
  test("an empty freshness renders nothing", () => {
    expect(renderIncidentFreshness({ rows: [], chatToMs: null, onCallStale: null })).toBe("");
  });

  test("each connection state, the stale on-call note and the chat bound", () => {
    const md = renderIncidentFreshness({
      rows: [
        { service: "slack", connected: false, lastSyncMs: null },
        { service: "github", connected: true, lastSyncMs: null },
        { service: "pagerduty", connected: true, lastSyncMs: T },
      ] as never,
      chatToMs: T,
      onCallStale: true,
    });
    expect(md).toContain("- slack: not connected");
    expect(md).toContain("- github: connected, never synced");
    expect(md).toContain("- pagerduty: last synced 2026-11-10 12:00 UTC");
    expect(md).toContain("- on-call data: older than 60 minutes");
    expect(md).toContain("- chat searched up to 2026-11-10 12:00 UTC");
  });
});

describe("renderTimeline", () => {
  test("no events renders the empty text and no Notes section", () => {
    const md = renderTimeline({ events: [], notes: [] });
    expect(md).toBe("## Timeline\n\n_No event to show._");
  });

  test("events keep seconds and notes are hardened plain text", () => {
    const tl: Timeline = {
      events: [
        {
          atMs: T + 5_000,
          atBasis: "observed",
          kind: "state_change",
          source: "pagerduty",
          itemId: null,
          text: "# forged\nheading",
          rule: null,
        },
      ],
      notes: ["history truncated"],
    };
    const md = renderTimeline(tl);
    expect(md).toContain("- 2026-11-10 12:00:05 UTC (observed) state_change:");
    expect(md).not.toContain("\n# forged");
    expect(md).toContain("## Notes\n\n- history truncated");
    expect(utcSecondsLabel(T)).toBe("2026-11-10 12:00:00 UTC");
  });
});

describe("renderCascadeSection", () => {
  const member = (recordId: string, role: CascadeMember["role"], reason: CascadeMember["reason"]) =>
    ({ recordId, role, reason }) as CascadeMember;
  const info = (title: string, service: string | null): CascadeInfo => ({
    title,
    source: "pagerduty",
    service,
    openedAtMs: T,
  });
  const group = (over: Partial<CascadeGroup> = {}): CascadeGroup => ({
    root: "r1",
    members: [
      member("r1", "root", { kind: "declared_dependency", dependents: 1 }),
      member("r2", "downstream", {
        kind: "declared_dependency",
        path: ["api", "db"],
      }),
      member("r3", "downstream", { kind: "shared_deployment", deploymentId: "d1" }),
      member("r4", "downstream", { kind: "time_only", minutesAfterRoot: 7 }),
      member("r5", "downstream", { kind: "time_only", minutesAfterRoot: -3 }),
    ],
    reachCapped: false,
    relation: "declared",
    relationLabel: "ranked by declared depends_on",
    ...over,
  });
  const infos = new Map<string, CascadeInfo>([
    ["r1", info("DB `down`", "db")],
    ["r2", info("API slow", null)],
  ]);

  test("the root sees itself as root candidate and every reason is spelled out", () => {
    const md = renderCascadeSection(group(), "r1", infos);
    expect(md).toContain("- This record is the ranked root candidate of 5 open records");
    expect(md).toContain("- Ranking: ranked by declared depends_on. It ranks candidates;");
    expect(md).toContain(
      "- Root candidate: DB down (pagerduty, db, opened 2026-11-10 12:00 UTC): 1 other open record in this window run on",
    );
    expect(md).toContain("depends on the root through api -> db (declared depends_on)");
    expect(md).toContain("record `r3`: cites the same deployment as the root");
    expect(md).toContain("no declared path to the root; opened 7 min after it");
    expect(md).toContain("no declared path to the root; opened 3 min before it");
    expect(md).not.toContain("too large");
    expect(md).not.toContain("More than 500");
  });

  test("a downstream record names the root without its backticks and carries both caveats", () => {
    const md = renderCascadeSection(group({ reachCapped: true }), "r2", infos, true);
    expect(md).toContain(
      "- This record is downstream of `DB down`, the ranked root candidate of 5",
    );
    expect(md).toContain("The dependency graph was too large to search completely");
    expect(md).toContain("More than 500 records are open");
  });

  test("an unknown root falls back to the generic name; a root ranked by time only says so; plural dependents", () => {
    const g = group({
      members: [
        member("r1", "root", { kind: "time_only", minutesAfterRoot: 0 }),
        member("r9", "downstream", { kind: "shared_deployment", deploymentId: "d" }),
      ],
    });
    const md = renderCascadeSection(g, "r9", new Map());
    expect(md).toContain("downstream of the root candidate, the ranked root candidate of 2");
    expect(md).toContain("ranked by open time (no declared dependency decides it)");
    const plural = renderCascadeSection(
      group({ members: [member("r1", "root", { kind: "declared_dependency", dependents: 3 })] }),
      "r1",
      new Map(),
    );
    expect(plural).toContain("3 other open records in this window");
  });
});
