import { describe, expect, test } from "bun:test";
import type { NegotiateBrief } from "./negotiate-types.ts";
import type { OncallBrief } from "./oncall-types.ts";
import { renderNegotiate, renderOncall } from "./render.ts";
import { DAY, T0 } from "./testing/render.coverage.test-helpers.ts";

function negotiateBrief(over: Partial<NegotiateBrief> = {}): NegotiateBrief {
  return {
    kind: "negotiate",
    agentVersion: 1,
    generatedAt: T0 + 90 * DAY,
    latencyMs: 700,
    gaps: [],
    query: { sinceMs: T0 },
    subject: { personId: "person:me", source: "override", displayName: "Me", isOther: false },
    sources: {
      personalDocsConfigured: false,
      personalDocsRecognised: [],
      personalDocsUnrecognised: [],
      personalDocsConfigKey: "[negotiate] personal_sources",
    },
    unavailableEvidence: ["on-call shifts"],
    authoredPrs: null,
    reviewedPrs: null,
    incidents: null,
    tickets: null,
    ownership: null,
    decisions: null,
    writing: null,
    ...over,
  };
}

const NO_EVIDENCE = { refs: [], total: 0 } as const;

describe("renderNegotiate", () => {
  test("enriched PR stats print a coverage suffix only when coverage is partial", () => {
    const partial = renderNegotiate(
      negotiateBrief({
        authoredPrs: {
          count: 5,
          merged: 4,
          mergedCoverage: { covered: 4, total: 5 },
          evidence: NO_EVIDENCE,
          stats: { additions: 120, deletions: 30, changedFiles: 9 },
          statsCoverage: { covered: 3, total: 5 },
        },
      }),
    );
    expect(partial).toContain("5 PR(s), 4 merged (merge status known for 4/5)");
    expect(partial).toContain("- stats: +120 / -30 across 9 file(s) (stats coverage 3/5)");
    const full = renderNegotiate(
      negotiateBrief({
        authoredPrs: {
          count: 2,
          merged: 2,
          mergedCoverage: { covered: 2, total: 2 },
          evidence: NO_EVIDENCE,
          stats: { additions: 7, deletions: 1, changedFiles: 2 },
          statsCoverage: { covered: 2, total: 2 },
        },
      }),
    );
    expect(full).toContain("- stats: +7 / -1 across 2 file(s)\n");
    expect(full).not.toContain("stats coverage");
  });

  test("directories-only ownership lists no services line and states when the pass last ran", () => {
    const md = renderNegotiate(
      negotiateBrief({
        ownership: {
          services: [],
          directories: ["src/billing"],
          lastPassAt: T0,
          truncated: false,
          unmappedIdentitiesInIndex: 0,
        },
      }),
    );
    expect(md).toContain("- directories: src/billing");
    expect(md).not.toContain("- services:");
    expect(md).not.toContain("- no recorded ownership");
    expect(md).toContain(`- ownership pass last ran ${new Date(T0).toISOString()}`);
    expect(md).not.toContain("never run");
  });

  test("a citation url that is unparsable or not http(s) renders as plain text", () => {
    const md = renderNegotiate(
      negotiateBrief({
        tickets: {
          opened: 3,
          closedByAuthoredPr: 0,
          agentActions: { excluded: 0, unmatched: 0 },
          evidence: {
            refs: [
              { title: "Broken link", url: "not a url" },
              { title: "Script link", url: "javascript:alert(1)" },
              { title: "Paren (link)", url: "https://jira.example/browse/A-1?x=(y)" },
            ],
            total: 3,
          },
        },
      }),
    );
    expect(md).toContain("  - Broken link\n");
    expect(md).not.toContain("](not a url)");
    expect(md).toContain("  - Script link\n");
    expect(md).not.toContain("javascript:");
    expect(md).toContain("  - [Paren (link)](https://jira.example/browse/A-1?x=%28y%29)");
  });
});

function oncallBrief(over: Partial<OncallBrief> = {}): OncallBrief {
  const now = T0 + 30 * DAY;
  return {
    kind: "oncall",
    agentVersion: 1,
    generatedAt: now,
    latencyMs: 12,
    gaps: [],
    query: { sinceMs: now - DAY, nowMs: now },
    selection: "auto_service",
    incident: {
      id: "pagerduty:inc-1",
      title: "Checkout 500s",
      url: null,
      status: "triggered",
      severity: null,
      urgency: null,
      openedAtMs: now - 3_600_000,
      pagerdutyServiceId: null,
      assigneeEmails: [],
    },
    otherActiveIncidents: [],
    syncFreshness: { lastSyncMs: now, ageMs: 0, reason: null },
    onCallNow: null,
    binding: { nimbusServiceId: null, pagerdutyServiceId: null },
    deployment: null,
    change: null,
    ciRun: null,
    messages: [],
    priorIncidents: [],
    counts: { messages: 0, priorIncidents: 0 },
    truncatedCount: 0,
    ...over,
  };
}

describe("renderOncall", () => {
  test("a CI run renders its linked title, result and time", () => {
    const md = renderOncall(
      oncallBrief({
        ciRun: {
          id: "ci-9",
          title: "deploy pipeline #9",
          url: "https://ci.example/runs/9",
          service: "github_actions",
          conclusion: "failure",
          atMs: T0,
        },
      }),
    );
    expect(md).toContain(
      "## CI\n\n- **Run:** [deploy pipeline #9](https://ci.example/runs/9)\n- **Result:** failure\n" +
        "- **At:** 2023-11-14 22:13Z",
    );
  });

  test("a CI run with no conclusion and no url says the result was not recorded", () => {
    const md = renderOncall(
      oncallBrief({
        ciRun: {
          id: "ci-10",
          title: "nightly",
          url: null,
          service: "jenkins",
          conclusion: null,
          atMs: T0,
        },
      }),
    );
    expect(md).toContain("- **Run:** nightly\n- **Result:** _not recorded_");
  });

  test("an incident with no service binding at all says not recorded, never unmapped", () => {
    const md = renderOncall(oncallBrief());
    expect(md).toContain("- **Service:** _not recorded_");
    expect(md).not.toContain("_unmapped");
  });

  test("a runner-up with no open time carries no `(opened …)` clause", () => {
    const md = renderOncall(
      oncallBrief({
        otherActiveIncidents: [{ id: "pagerduty:inc-2", title: "Queue lag", openedAtMs: null }],
      }),
    );
    expect(md).toContain("Other active incidents on this service:");
    expect(md).toContain("- `pagerduty:inc-2` — Queue lag\n");
    expect(md).not.toContain("Queue lag (opened");
  });

  test("a partly-recorded diffstat counts the missing figures as zero; one file is singular", () => {
    const md = renderOncall(
      oncallBrief({
        change: {
          id: "pr-1",
          title: "Fix pool",
          url: null,
          service: "github",
          mergedAtMs: null,
          additions: null,
          deletions: 5,
          changedFiles: 1,
        },
      }),
    );
    expect(md).toContain("- **Merged:** _not recorded_");
    expect(md).toContain("- **Size:** +0 −5 across 1 file\n");
    const noFiles = renderOncall(
      oncallBrief({
        change: {
          id: "pr-2",
          title: "Bump",
          url: null,
          service: "github",
          mergedAtMs: T0,
          additions: 3,
          deletions: null,
          changedFiles: null,
        },
      }),
    );
    expect(noFiles).toContain("- **Size:** +3 −0 across 0 files");
  });

  test("a prior incident with no open time and no recorded resolver", () => {
    const md = renderOncall(
      oncallBrief({
        priorIncidents: [
          {
            id: "pagerduty:old-1",
            title: "Earlier 500s",
            url: null,
            openedAtMs: null,
            resolvedAtMs: T0,
            closed: true,
            resolvedByEmail: null,
          },
        ],
        counts: { messages: 0, priorIncidents: 1 },
      }),
    );
    expect(md).toContain("- Earlier 500s — opened date unknown, closed 2023-11-14 22:13Z");
    expect(md).not.toContain("closed 2023-11-14 22:13Z by");
  });
});
