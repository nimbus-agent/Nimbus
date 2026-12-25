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
            prGap: "incomplete_merge_data",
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
            { name: "lead time", value: 95_400, unit: "seconds_median", gap: "low_sample" },
            { name: "change failure rate", value: 0.1, unit: "ratio", gap: null },
            {
              name: "time to restore",
              value: null,
              unit: "seconds_median",
              gap: "no_pagerduty_mapping",
            },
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
        zeroRows: ["statsig"],
        emptyBindings: ["pay: launchdarkly:app matches no indexed flag"],
        unboundServices: ["web"],
      },
    },
    incidents: {
      ok: true,
      value: [
        { id: "pay", kind: "count", open: 3, capped: false, unknown: 2, unsynced: [] },
        { id: "web", kind: "no_bindings" },
        { id: "ledger", kind: "unsynced", sources: ["pagerduty"] },
        { id: "ops", kind: "count", open: 200, capped: true, unknown: 0, unsynced: [] },
        { id: "batch", kind: "no_data", unsynced: [] },
      ],
    },
    security: {
      ok: true,
      value: [
        {
          id: "pay",
          kind: "counts",
          critical: 2,
          high: 3,
          oldestCritical: { firstSeenMs: Date.parse("2026-11-01T00:00:00Z"), label: "CVE-2024-1" },
          shared: [],
          uncoveredRepos: [],
        },
        { id: "web", kind: "no_scanner_data" },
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
    expect(md).toContain(
      "1. pay — 12 merged PRs (incomplete_merge_data), deploys not measured (ci_not_evaluable)",
    );
    expect(md).toContain("web — no merged PRs or deploys recorded in the window");
    expect(md).toContain("pay — deployment frequency: not measured (ci_not_evaluable)");
    expect(md).toContain("pay — lead time: 26.5 h median (low_sample)");
    expect(md).toContain("pay — change failure rate: 10%");
    expect(md).toContain("0 bound statsig flags indexed");
    expect(md).toContain("ledger — pagerduty not synced");
    expect(md).toContain("2 stale, 5 fresh, 1 not judged");
    expect(md).toContain("unleash not synced");
    expect(md).toContain("web binds no feature flags");
    expect(md).toContain("pay — 3 open, 2 of unknown status");
    expect(md).toContain("web — no incident bindings");
    expect(md).not.toMatch(/\b0 deploys\b|\b0 open\b/);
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

  test("lanes that failed for one reason share one sentence naming them all", () => {
    const failed = { ok: false as const, reason: "no declared service is in scope" };
    const b = brief({
      change: failed,
      dora: failed,
      flags: failed,
      incidents: failed,
      security: failed,
    });
    const md = renderExcellence(b);
    expect(md).toContain(
      "recent change, DORA, flags, incidents and security could not be computed: no declared service is in scope",
    );
    expect(md.split("could not be computed").length - 1).toBe(1);
    expect(md.split("_Not computed; the reason is at the top._").length - 1).toBe(5);
    expect(contractViolations(b, md)).toEqual([]);
    expect(contractViolations(b, md.replace("DORA, ", ""))).not.toEqual([]);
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
            zeroRows: [],
            emptyBindings: [],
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
            zeroRows: [],
            emptyBindings: [],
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
    expect(anchors).toContain("pay — deployment frequency: not measured (ci_not_evaluable)");
    const whole = requiredPhrases(brief()).flatMap((d) => d.anchors);
    expect(contractViolations(brief(), renderExcellence(brief()))).toEqual([]);
    for (const a of [
      "1. pay — 12 merged PRs (incomplete_merge_data), deploys not measured (ci_not_evaluable)".slice(
        3,
      ),
      "web binds no feature flags",
      "web — no incident bindings",
      "ledger — pagerduty not synced",
      "0 bound statsig flags indexed",
      "pay: launchdarkly:app matches no indexed flag",
      "ops — 200+ open",
      "batch — no incident records yet (the incident engine has assembled none)",
    ]) {
      expect(whole).toContain(a);
    }
    expect(anchors).toContain("unleash not synced");
    const dropped = md.replace(
      "incidents could not be computed: no incident data",
      "incidents look fine",
    );
    expect(contractViolations(b, dropped).length).toBeGreaterThan(0);
  });

  test("an unbound flags lane is a disclosure too", () => {
    const b = brief({ flags: { ok: true, value: { kind: "unbound" } } });
    expect(requiredPhrases(b).flatMap((d) => d.anchors)).toContain(
      "no feature flags are bound to these services",
    );
  });
});
