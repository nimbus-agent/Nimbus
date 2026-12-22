import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { changeFailureRate } from "./dora.ts";
import {
  baseConfig,
  freshDb,
  NOW,
  ONE_DAY,
  SINCE,
  setupDoraTests,
} from "./testing/dora.test-helpers.ts";

const fixture = setupDoraTests();
const { resetSeq, insertItem, insertCiRun, insertIncident } = fixture;

// ---------------------------------------------------------------------------
// changeFailureRate
// ---------------------------------------------------------------------------
describe("changeFailureRate", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
    resetSeq();
  });
  afterEach(() => {
    db.close();
  });

  test("returns no_repos when repos is empty", () => {
    const cfg = baseConfig({ repos: [] });
    const result = changeFailureRate(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("no_repos");
    expect(result.value).toBeNull();
    expect(result.unit).toBe("ratio");
  });

  test("returns no_deployment_data when no deploys", () => {
    const cfg = baseConfig({ deployEnvironments: [] });
    const result = changeFailureRate(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("no_deployment_data");
  });

  test("returns no_pagerduty_mapping when no pd services configured", () => {
    const cfg = baseConfig({ deployEnvironments: [], pagerdutyServices: [] });
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo");
    const result = changeFailureRate(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("no_pagerduty_mapping");
    expect(result.sample).toBe(1);
    expect(result.value).toBeNull();
  });

  test("returns 0 ratio when no incidents in window", () => {
    const cfg = baseConfig({ deployEnvironments: [], pagerdutyServices: ["pd-svc-1"] });
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo");
    insertCiRun(db, "github_actions", "Deploy main", NOW - 2 * ONE_DAY, "org/repo");
    insertCiRun(db, "github_actions", "Deploy main", NOW - 3 * ONE_DAY, "org/repo");
    const result = changeFailureRate(db, cfg, NOW, SINCE);
    expect(result.value).toBe(0);
    expect(result.gap).toBeNull();
    expect(result.sample).toBe(3);
  });

  // The attribution hole (metrics-series design § 5). `selectResolvedIncidents` windows on
  // `modified_at` — RESOLUTION time for a resolved incident — while attribution compares
  // `opened_at_ms`. An incident opened inside the window right after a deploy, but resolved
  // after the window's upper edge, was therefore never even a candidate, and its deploy was
  // reported CLEAN. `mttr` exists because resolution lag runs to days, so this is the normal
  // case near any upper edge, not a corner.
  test("counts an incident opened in-window but resolved after the upper edge", () => {
    const cfg = baseConfig({ deployEnvironments: [], pagerdutyServices: ["pd-svc-1"] });
    const deployAt = NOW - 30 * 60_000; // 30 min before the upper edge
    insertCiRun(db, "github_actions", "Deploy main", deployAt, "org/repo");
    // Opened 10 min after the deploy (inside the 60-min incident window, and inside the
    // metric window); resolved THREE DAYS after the upper edge, so `modified_at` is far
    // outside [NOW - SINCE, NOW].
    insertIncident(db, "pd-svc-1", NOW + 3 * ONE_DAY, deployAt + 600_000);
    const result = changeFailureRate(db, cfg, NOW, SINCE);
    expect(result.value).toBe(1);
    expect(result.sample).toBe(1);
  });

  // The rider the design names: only the INCIDENT lookup widens. `deploys.length` is the
  // denominator, so widening the deploy selection would change the number the metric reports.
  test("does not widen the deploy denominator past the upper edge", () => {
    const cfg = baseConfig({ deployEnvironments: [], pagerdutyServices: ["pd-svc-1"] });
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo");
    insertCiRun(db, "github_actions", "Deploy main", NOW + ONE_DAY, "org/repo"); // future
    const result = changeFailureRate(db, cfg, NOW, SINCE);
    expect(result.sample).toBe(1);
  });

  // An incident opened AFTER the upper edge can still belong to an in-window deploy, if it
  // opened within `incidentWindowMinutes` of it — which is why the candidate window extends
  // past the edge by exactly that much, and no further.
  test("attributes an incident opened just past the edge, within the incident window", () => {
    const cfg = baseConfig({ deployEnvironments: [], pagerdutyServices: ["pd-svc-1"] });
    const deployAt = NOW - 10 * 60_000; // 10 min before the edge
    insertCiRun(db, "github_actions", "Deploy main", deployAt, "org/repo");
    insertIncident(db, "pd-svc-1", NOW + ONE_DAY, NOW + 20 * 60_000); // 30 min after deploy
    expect(changeFailureRate(db, cfg, NOW, SINCE).value).toBe(1);
  });

  test("ignores an incident opened beyond the incident window past the edge", () => {
    const cfg = baseConfig({ deployEnvironments: [], pagerdutyServices: ["pd-svc-1"] });
    const deployAt = NOW - 10 * 60_000;
    insertCiRun(db, "github_actions", "Deploy main", deployAt, "org/repo");
    // Opened 2h after the deploy — outside the 60-min incident window.
    insertIncident(db, "pd-svc-1", NOW + ONE_DAY, NOW + 110 * 60_000);
    expect(changeFailureRate(db, cfg, NOW, SINCE).value).toBe(0);
  });

  test("survives an incident row whose metadata is not valid JSON", () => {
    const cfg = baseConfig({ deployEnvironments: [], pagerdutyServices: ["pd-svc-1"] });
    const deployAt = NOW - ONE_DAY;
    insertCiRun(db, "github_actions", "Deploy main", deployAt, "org/repo");
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
       VALUES ('bad-json', 'pagerduty', 'incident', 'ext-bad', 'Incident', ?, '{not json', ?)`,
      [NOW - ONE_DAY, NOW - ONE_DAY],
    );
    insertIncident(db, "pd-svc-1", NOW - ONE_DAY + 700_000, deployAt + 600_000);
    expect(changeFailureRate(db, cfg, NOW, SINCE).value).toBe(1);
  });

  test("attributes incident to the most-recent deploy before the incident", () => {
    const cfg = baseConfig({ deployEnvironments: [], pagerdutyServices: ["pd-svc-1"] });
    const deployAt1 = NOW - 3 * ONE_DAY;
    const deployAt2 = NOW - 2 * ONE_DAY;
    const deployAt3 = NOW - ONE_DAY;
    insertCiRun(db, "github_actions", "Deploy main", deployAt1, "org/repo");
    insertCiRun(db, "github_actions", "Deploy main", deployAt2, "org/repo");
    insertCiRun(db, "github_actions", "Deploy main", deployAt3, "org/repo");
    // Incident opened shortly after deploy 2
    const incidentOpened = deployAt2 + 1_800_000; // 30 min after deploy2 (within 60 min window)
    insertIncident(db, "pd-svc-1", NOW - ONE_DAY - 100_000, incidentOpened);
    const result = changeFailureRate(db, cfg, NOW, SINCE);
    // 1 of 3 deploys failed
    expect(result.value).toBeCloseTo(1 / 3);
    expect(result.gap).toBeNull();
  });

  test("incident outside window is not attributed", () => {
    const cfg = baseConfig({ deployEnvironments: [], pagerdutyServices: ["pd-svc-1"] });
    const deployAt = NOW - 3 * ONE_DAY;
    insertCiRun(db, "github_actions", "Deploy main", deployAt, "org/repo");
    insertCiRun(db, "github_actions", "Deploy main", NOW - 2 * ONE_DAY, "org/repo");
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo");
    // Incident opened 2 hours after deploy (outside 60-min window)
    const incidentOpened = deployAt + 2 * 3_600_000;
    insertIncident(db, "pd-svc-1", NOW - 100_000, incidentOpened);
    const result = changeFailureRate(db, cfg, NOW, SINCE);
    expect(result.value).toBe(0); // no attribution
  });

  test("incident before all deploys is not attributed", () => {
    const cfg = baseConfig({ deployEnvironments: [], pagerdutyServices: ["pd-svc-1"] });
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo");
    insertCiRun(db, "github_actions", "Deploy main", NOW - 2 * ONE_DAY, "org/repo");
    insertCiRun(db, "github_actions", "Deploy main", NOW - 3 * ONE_DAY, "org/repo");
    // Incident opened 29 days ago (before all deploys in sample)
    const incidentOpened = NOW - 29 * ONE_DAY;
    insertIncident(db, "pd-svc-1", NOW - 100_000, incidentOpened);
    const result = changeFailureRate(db, cfg, NOW, SINCE);
    expect(result.value).toBe(0);
  });

  test("low_sample gap when fewer than 3 deploys", () => {
    const cfg = baseConfig({ deployEnvironments: [], pagerdutyServices: ["pd-svc-1"] });
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo");
    const result = changeFailureRate(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("low_sample");
  });

  // BEHAVIOUR CHANGED, deliberately. This asserted `0` until the `resolved` predicate was
  // dropped: a deploy that caused an outage was reported CLEAN for as long as the outage was
  // still burning, and only became a change failure once somebody closed the ticket. Whether an
  // incident has been fixed says nothing about whether a deploy caused it — `resolved` is
  // MTTR's requirement, inherited here from a shared helper and never CFR's own.
  test("attributes a still-burning incident, which resolution status does not bear on", () => {
    const cfg = baseConfig({ deployEnvironments: [], pagerdutyServices: ["pd-svc-1"] });
    const deployAt = NOW - 2 * ONE_DAY;
    insertCiRun(db, "github_actions", "Deploy main", deployAt, "org/repo");
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo");
    insertCiRun(db, "github_actions", "Deploy main", NOW - 3 * ONE_DAY, "org/repo");
    insertItem(db, "pagerduty", "incident", "Active Incident", NOW - ONE_DAY - 100_000, {
      status: "acknowledged",
      pagerduty_service_id: "pd-svc-1",
      opened_at_ms: deployAt + 1_000_000,
    });
    const result = changeFailureRate(db, cfg, NOW, SINCE);
    // One of three deploys blamed — and the value proves it is the RIGHT one, since a wrong
    // attribution would give the same ratio only by coincidence at this sample size.
    expect(result.value).toBeCloseTo(1 / 3, 10);
    expect(result.sample).toBe(3);
  });

  test("attributes a triggered incident too, not only an acknowledged one", () => {
    const cfg = baseConfig({ deployEnvironments: [], pagerdutyServices: ["pd-svc-1"] });
    const deployAt = NOW - 2 * ONE_DAY;
    insertCiRun(db, "github_actions", "Deploy main", deployAt, "org/repo");
    insertItem(db, "pagerduty", "incident", "Firing", NOW - ONE_DAY, {
      status: "triggered",
      pagerduty_service_id: "pd-svc-1",
      opened_at_ms: deployAt + 600_000,
    });
    expect(changeFailureRate(db, cfg, NOW, SINCE).value).toBe(1);
  });

  // The reason this is more than a corner case. A resolved incident whose row we have not
  // re-synced still reads `triggered` here, so while status gated attribution, CFR silently
  // depended on how fresh the PagerDuty sync happened to be — which nobody chose.
  test("does not depend on sync freshness: same answer whatever the stored status", () => {
    const cfg = baseConfig({ deployEnvironments: [], pagerdutyServices: ["pd-svc-1"] });
    const deployAt = NOW - 2 * ONE_DAY;
    const values: (number | null)[] = [];
    for (const status of ["triggered", "acknowledged", "resolved"]) {
      const fresh = freshDb();
      resetSeq();
      insertCiRun(fresh, "github_actions", "Deploy main", deployAt, "org/repo");
      insertItem(fresh, "pagerduty", "incident", "Incident", NOW - ONE_DAY, {
        status,
        pagerduty_service_id: "pd-svc-1",
        opened_at_ms: deployAt + 600_000,
      });
      values.push(changeFailureRate(fresh, cfg, NOW, SINCE).value);
      fresh.close();
    }
    expect(values).toEqual([1, 1, 1]);
  });

  // BEHAVIOUR CHANGED, deliberately. This test asserted the opposite until 2026-09-11: an
  // incident carrying no `opened_at_ms` was attributed via its `synced_at`. That is our INDEXING
  // time, so it blamed whichever deploy happened to precede the moment we happened to index the
  // row — a number with no relationship to what occurred. Such an incident is now excluded from
  // attribution, matching the rule `stats.ts`'s `incidentsOpened` already states. Three deploys,
  // so the assertion also proves no OTHER deploy inherits the blame.
  test("incident with no opened_at_ms is excluded rather than attributed via synced_at", () => {
    const cfg = baseConfig({ deployEnvironments: [], pagerdutyServices: ["pd-svc-1"] });
    const deployAt = NOW - 2 * ONE_DAY;
    insertCiRun(db, "github_actions", "Deploy main", deployAt, "org/repo");
    insertCiRun(db, "github_actions", "Deploy main", NOW - ONE_DAY, "org/repo");
    insertCiRun(db, "github_actions", "Deploy main", NOW - 3 * ONE_DAY, "org/repo");
    // Insert incident without opened_at_ms — synced_at is within window of deployAt
    const syncedAt = deployAt + 1_800_000; // 30 min after deploy
    fixture.itemSeq += 1;
    const incId = `item-${fixture.itemSeq}`;
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
       VALUES (?, 'pagerduty', 'incident', ?, 'Incident fallback', ?, ?, ?)`,
      [
        incId,
        `ext-${fixture.itemSeq}`,
        NOW - ONE_DAY,
        JSON.stringify({ status: "resolved", pagerduty_service_id: "pd-svc-1" }),
        // no opened_at_ms → fallback to synced_at
        syncedAt,
      ],
    );
    const result = changeFailureRate(db, cfg, NOW, SINCE);
    // synced_at = deployAt + 30min, which the old fallback treated as the open time.
    expect(result.value).toBe(0);
    expect(result.sample).toBe(3);
  });
});
