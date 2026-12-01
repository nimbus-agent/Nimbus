import { describe, expect, test } from "bun:test";

import { contractViolations, requiredPhrases } from "../brief-contract.ts";
import type { ExcellenceBrief } from "../excellence-types.ts";
import { renderExcellence } from "./excellence.ts";

function brief(over: Partial<ExcellenceBrief> = {}): ExcellenceBrief {
  return {
    kind: "excellence",
    agentVersion: 1,
    generatedAt: 0,
    latencyMs: 120,
    gaps: [],
    query: { service: null, team: null, windowDays: 30 },
    services: [
      { id: "pay", declared: true, owners: [{ value: "@acme/pay", source: "CODEOWNERS" }] },
      { id: "web", declared: true, owners: [] },
      { id: "ledger", declared: false, owners: [{ value: "group:fin", source: "backstage" }] },
    ],
    change: {
      ok: true,
      value: {
        rows: [
          {
            id: "pay",
            kind: "active",
            prs: 12,
            prGap: null,
            deploys: null,
            deployGap: "ci_not_evaluable",
            total: 12,
          },
          { id: "web", kind: "quiet" },
        ],
        top: ["pay"],
      },
    },
    dora: {
      ok: true,
      value: [
        {
          id: "pay",
          metrics: [
            {
              name: "deployment frequency",
              value: null,
              unit: "deploys_per_day",
              gap: "ci_not_evaluable",
            },
            { name: "lead time", value: 26.5, unit: "hours", gap: "low_sample" },
            { name: "change failure rate", value: 0.1, unit: "ratio", gap: null },
            { name: "time to restore", value: null, unit: "hours", gap: "no_pagerduty_mapping" },
          ],
        },
      ],
    },
    flags: {
      ok: true,
      value: {
        kind: "counts",
        stale: 2,
        fresh: 5,
        notJudged: 1,
        archived: 0,
        notApplicable: 0,
        staleKeys: ["launchdarkly:web:old-checkout", "statsig:gate:beta"],
        unsynced: ["unleash"],
        unboundServices: ["web"],
      },
    },
    incidents: {
      ok: true,
      value: [
        { id: "pay", kind: "count", open: 3, capped: false },
        { id: "web", kind: "no_bindings" },
      ],
    },
    ...over,
  };
}

describe("renderExcellence", () => {
  test("renders every lane, with gaps beside values and no 0 for an unknown", () => {
    const md = renderExcellence(brief());
    expect(md).toContain("# Excellence · all declared services");
    expect(md).toContain("ledger (catalog only)");
    expect(md).toContain("1. pay — 12 merged PRs, deploys not measured (ci_not_evaluable)");
    expect(md).toContain("web — no merged PRs or deploys recorded in the window");
    expect(md).toContain("deployment frequency: not measured (ci_not_evaluable)");
    expect(md).toContain("lead time: 26.5 hours (low_sample)");
    expect(md).toContain("change failure rate: 0.1 ratio");
    expect(md).toContain("2 stale, 5 fresh, 1 not judged");
    expect(md).toContain("unleash not synced");
    expect(md).toContain("web binds no feature flags");
    expect(md).toContain("pay — 3 open");
    expect(md).toContain("web — no incident bindings");
    expect(md).not.toMatch(/deploys: 0|0 open/);
  });

  test("a lane that could not be computed says so with its reason", () => {
    const md = renderExcellence(
      brief({
        change: { ok: false, reason: "metrics store unreadable" },
        dora: { ok: false, reason: "no recent-change ranking" },
        flags: { ok: false, reason: "launchdarkly not synced" },
        incidents: { ok: false, reason: "no incident data" },
      }),
    );
    expect(md).toContain("recent change could not be computed: metrics store unreadable");
    expect(md).toContain("DORA could not be computed: no recent-change ranking");
    expect(md).toContain("flags could not be computed: launchdarkly not synced");
    expect(md).toContain("incidents could not be computed: no incident data");
  });

  test("flags: all not judged, and the no-judgeable branch", () => {
    const allUnjudged = renderExcellence(
      brief({
        flags: {
          ok: true,
          value: {
            kind: "counts",
            stale: 0,
            fresh: 0,
            notJudged: 4,
            archived: 0,
            notApplicable: 0,
            staleKeys: [],
            unsynced: [],
            unboundServices: [],
          },
        },
      }),
    );
    expect(allUnjudged).toContain("0 stale (all 4 not judged)");
    const none = renderExcellence(
      brief({
        flags: {
          ok: true,
          value: {
            kind: "counts",
            stale: 0,
            fresh: 0,
            notJudged: 0,
            archived: 2,
            notApplicable: 1,
            staleKeys: [],
            unsynced: [],
            unboundServices: [],
          },
        },
      }),
    );
    expect(none).toContain("no judgeable flags (2 archived, 1 not applicable)");
  });

  test("the contract requires the gap and could-not-be-computed phrases the brief rendered", () => {
    const b = brief({ incidents: { ok: false, reason: "no incident data" } });
    const md = renderExcellence(b);
    expect(contractViolations(b, md)).toEqual([]);
    const anchors = requiredPhrases(b).flatMap((d) => d.anchors);
    expect(anchors).toContain("incidents could not be computed: no incident data");
    expect(anchors).toContain("deployment frequency: not measured (ci_not_evaluable)");
    expect(anchors).toContain("unleash not synced");
    const dropped = md.replace(
      "incidents could not be computed: no incident data",
      "incidents look fine",
    );
    expect(contractViolations(b, dropped).length).toBeGreaterThan(0);
  });
});
