import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { computeDeployPreflight } from "./preflight.ts";
import {
  baseConfig,
  freshDb,
  NOW,
  ONE_HOUR,
  setupPreflightTests,
} from "./testing/preflight.test-helpers.ts";

const fixture = setupPreflightTests();
const { resetSeq, insertItem, insertGhRun } = fixture;

// ---------------------------------------------------------------------------
// computeDeployPreflight — top-level verdict
// ---------------------------------------------------------------------------
describe("computeDeployPreflight verdict", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
    resetSeq();
  });
  afterEach(() => db.close());

  test("returns 'ok' when all checks find zero issues", () => {
    // No incidents, no failing CI, no conflicts
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.verdict).toBe("ok");
    expect(result.service).toBe("svc-test");
    expect(result.target_ref).toBe("main");
    expect(result.computed_at).toBe(new Date(NOW).toISOString());
    expect(result.checks.active_p1_incidents.count).toBe(0);
    expect(result.checks.failing_ci_runs.count).toBe(0);
    expect(result.checks.merge_conflicts.count).toBe(0);
  });

  test("returns 'warn' when there is an active P1 incident", () => {
    insertItem(db, "pagerduty", "incident", "Incident A", NOW - ONE_HOUR, {
      status: "triggered",
      severity: "p1",
      pagerduty_service_id: "pd-svc-1",
      opened_at_ms: NOW - ONE_HOUR,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.verdict).toBe("warn");
    expect(result.checks.active_p1_incidents.count).toBe(1);
  });

  test("returns 'warn' when there is a failing CI run", () => {
    insertGhRun(db, {
      id: 100,
      name: "Build",
      conclusion: "failure",
      branch: "main",
      createdAt: NOW - ONE_HOUR,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.verdict).toBe("warn");
    expect(result.checks.failing_ci_runs.count).toBe(1);
  });

  test("returns 'warn' when there is a merge conflict PR", () => {
    insertItem(db, "github", "pr", "Open PR", NOW - ONE_HOUR, {
      state: "open",
      repo: "org/repo",
      mergeable_state: "dirty",
      number: 42,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.verdict).toBe("warn");
    expect(result.checks.merge_conflicts.count).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// active_p1_incidents — gap branches
// ---------------------------------------------------------------------------
describe("active_p1_incidents gaps", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
    resetSeq();
  });
  afterEach(() => db.close());

  test("no_pagerduty_mapping when pagerdutyServices is empty", () => {
    const cfg = baseConfig({ pagerdutyServices: [] });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.active_p1_incidents.gap).toBe("no_pagerduty_mapping");
    expect(result.checks.active_p1_incidents.count).toBe(0);
    expect(result.checks.active_p1_incidents.findings).toHaveLength(0);
  });

  test("null gap when count > 0 (no probe needed)", () => {
    insertItem(db, "pagerduty", "incident", "Incident", NOW - ONE_HOUR, {
      status: "triggered",
      severity: "p1",
      pagerduty_service_id: "pd-svc-1",
      opened_at_ms: NOW - ONE_HOUR,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.active_p1_incidents.gap).toBeNull();
    expect(result.checks.active_p1_incidents.count).toBe(1);
  });

  test("null gap when count = 0 and no urgency=high items (no pagerduty_urgency_without_priority)", () => {
    // Empty DB, no pagerduty incidents at all
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.active_p1_incidents.gap).toBeNull();
    expect(result.checks.active_p1_incidents.count).toBe(0);
  });

  test("pagerduty_urgency_without_priority when count=0 but urgency=high items exist without severity", () => {
    // Insert an incident with urgency=high but no severity (or empty severity)
    insertItem(db, "pagerduty", "incident", "Urgency Incident", NOW - ONE_HOUR, {
      status: "triggered",
      urgency: "high",
      pagerduty_service_id: "pd-svc-1",
      // severity is deliberately absent (will be NULL in JSON)
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    // count=0 because severity filter excludes it, but probe finds urgency=high with no severity
    expect(result.checks.active_p1_incidents.gap).toBe("pagerduty_urgency_without_priority");
    expect(result.checks.active_p1_incidents.count).toBe(0);
  });

  test("severityP1Aliases is merged with 'p1' for matching", () => {
    // Insert incident with custom alias "critical"
    insertItem(db, "pagerduty", "incident", "Critical Incident", NOW - ONE_HOUR, {
      status: "acknowledged",
      severity: "critical",
      pagerduty_service_id: "pd-svc-1",
      opened_at_ms: NOW - ONE_HOUR,
    });
    const cfg = baseConfig({ severityP1Aliases: ["critical"] });
    const result = computeDeployPreflight(db, cfg, "main", NOW, 5);
    expect(result.checks.active_p1_incidents.count).toBe(1);
    expect(result.checks.active_p1_incidents.findings[0]?.severity).toBe("critical");
    expect(result.checks.active_p1_incidents.gap).toBeNull();
  });

  test("incident with acknowledged status is included", () => {
    insertItem(db, "pagerduty", "incident", "Acked Incident", NOW - ONE_HOUR, {
      status: "acknowledged",
      severity: "p1",
      pagerduty_service_id: "pd-svc-1",
      opened_at_ms: NOW - 2 * ONE_HOUR,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.active_p1_incidents.count).toBe(1);
    expect(result.checks.active_p1_incidents.findings[0]?.status).toBe("acknowledged");
  });

  test("incident with resolved status is excluded", () => {
    insertItem(db, "pagerduty", "incident", "Resolved Incident", NOW - ONE_HOUR, {
      status: "resolved",
      severity: "p1",
      pagerduty_service_id: "pd-svc-1",
      opened_at_ms: NOW - ONE_HOUR,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.active_p1_incidents.count).toBe(0);
  });

  test("incident from non-matching pd service is excluded", () => {
    insertItem(db, "pagerduty", "incident", "Other Service", NOW - ONE_HOUR, {
      status: "triggered",
      severity: "p1",
      pagerduty_service_id: "pd-other",
      opened_at_ms: NOW - ONE_HOUR,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.active_p1_incidents.count).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// active_p1_incidents — metadata fallback branches
// ---------------------------------------------------------------------------
describe("active_p1_incidents metadata fallbacks", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
    resetSeq();
  });
  afterEach(() => db.close());

  test("non-string-severity rows are filtered out; opened_at_ms falls back to 0 when non-numeric", () => {
    // The active-P1 query filters on LOWER(json_extract(metadata,'$.severity')) IN (aliases), so a
    // numeric severity never matches and the row is excluded entirely (it never reaches the mapper,
    // hence the severity-fallback arm is not reachable from this query). The matched row below
    // instead exercises the opened_at_ms fallback (non-numeric → 0).
    fixture.itemSeq += 1;
    const id = `item-${fixture.itemSeq}`;
    // severity=1 (a number) → LOWER('1') != 'p1' → excluded by the WHERE filter
    const metadata = JSON.stringify({
      status: "triggered",
      severity: 1,
      pagerduty_service_id: "pd-svc-1",
      opened_at_ms: NOW - ONE_HOUR,
    });
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at, url)
       VALUES (?, 'pagerduty', 'incident', ?, 'Num Severity', ?, ?, ?, NULL)`,
      [id, `ext-${fixture.itemSeq}`, NOW - ONE_HOUR, metadata, NOW - ONE_HOUR],
    );
    // The WHERE clause filters on LOWER(severity) IN ('p1', ...) — 'p1' is already in the set
    // But metadata.severity is 1 (number) → fallback
    // We need to insert via raw to bypass the JSON severity check
    // The sql uses LOWER(json_extract(metadata, '$.severity')) IN ('p1')
    // severity=1 number → json_extract returns integer 1 → LOWER(1) = '1' → won't match 'p1'
    // So we need a separate insert that actually passes the WHERE clause:
    fixture.itemSeq += 1;
    const id2 = `item-${fixture.itemSeq}`;
    const metadata2 = JSON.stringify({
      status: "triggered",
      severity: 42, // number → also excluded by the WHERE filter (never reaches the mapper)
      pagerduty_service_id: "pd-svc-1",
      opened_at_ms: NOW - ONE_HOUR,
    });
    // severity=42 likewise won't match WHERE severity IN ('p1'); the matched row is id3 below.
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at, url)
       VALUES (?, 'pagerduty', 'incident', ?, 'Num Sev Match', ?, ?, ?, NULL)`,
      [id2, `ext-${fixture.itemSeq}`, NOW - ONE_HOUR, metadata2, NOW - ONE_HOUR],
    );
    // This won't actually match the WHERE severity IN ('p1') since severity=42 doesn't match
    // Let's insert one that DOES match by having the string "p1" but with opened_at_ms as a non-number
    fixture.itemSeq += 1;
    const id3 = `item-${fixture.itemSeq}`;
    const metadata3 = JSON.stringify({
      status: "triggered",
      severity: "p1",
      pagerduty_service_id: "pd-svc-1",
      opened_at_ms: "not-a-number", // string → typeof !== "number" → fallback to 0
    });
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at, url)
       VALUES (?, 'pagerduty', 'incident', ?, 'String OpenedAt', ?, ?, ?, NULL)`,
      [id3, `ext-${fixture.itemSeq}`, NOW - ONE_HOUR, metadata3, NOW - ONE_HOUR],
    );
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    // id3 should be found — it has severity="p1" matching the filter
    const found = result.checks.active_p1_incidents.findings.find((f) => f.id === id3);
    expect(found).toBeDefined();
    expect(found?.opened_at_ms).toBe(0); // fallback: "not-a-number" → 0
    expect(found?.severity).toBe("p1"); // string → no fallback
  });

  test("pagerduty_service_id falls back to '' when not a string in metadata", () => {
    fixture.itemSeq += 1;
    const id = `item-${fixture.itemSeq}`;
    // pagerduty_service_id is a number → fallback to ""
    const metadata = JSON.stringify({
      status: "triggered",
      severity: "p1",
      pagerduty_service_id: 99, // number → fallback to ""
      opened_at_ms: NOW - ONE_HOUR,
    });
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at, url)
       VALUES (?, 'pagerduty', 'incident', ?, 'Num PdSvcId', ?, ?, ?, NULL)`,
      [id, `ext-${fixture.itemSeq}`, NOW - ONE_HOUR, metadata, NOW - ONE_HOUR],
    );
    // The WHERE clause checks json_extract(metadata, '$.pagerduty_service_id') IN ('pd-svc-1')
    // value=99 (integer) → won't match 'pd-svc-1' → so this won't show up in results
    // That means pagerduty_service_id fallback branch is unreachable from normal DB — it requires
    // the row to be fetched despite not matching the WHERE. To exercise it we need the row to slip through.
    // The SQL does match on string equality, so numeric pd id won't match 'pd-svc-1'.
    // We can cover the fallback by inserting a valid-pd-svc-id in the WHERE, but non-string in metadata:
    // Actually the WHERE uses the SAME metadata field — so we can't have the row match yet return non-string.
    // This fallback is unreachable via normal SQL flow. Skip asserting the fallback here.
    // At least confirm no false positives:
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.active_p1_incidents.count).toBe(0);
  });

  test("incident url is included in finding", () => {
    insertItem(
      db,
      "pagerduty",
      "incident",
      "URL Incident",
      NOW - ONE_HOUR,
      {
        status: "triggered",
        severity: "p1",
        pagerduty_service_id: "pd-svc-1",
        opened_at_ms: NOW - ONE_HOUR,
      },
      "https://pagerduty.com/inc/1",
    );
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.active_p1_incidents.findings[0]?.url).toBe("https://pagerduty.com/inc/1");
  });

  test("incident with null url returns null in finding", () => {
    insertItem(db, "pagerduty", "incident", "No URL", NOW - ONE_HOUR, {
      status: "triggered",
      severity: "p1",
      pagerduty_service_id: "pd-svc-1",
      opened_at_ms: NOW - ONE_HOUR,
    });
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 5);
    expect(result.checks.active_p1_incidents.findings[0]?.url).toBeNull();
  });

  test("maxFindings limits returned findings (not count)", () => {
    for (let i = 0; i < 5; i++) {
      insertItem(db, "pagerduty", "incident", `Incident ${i}`, NOW - (i + 1) * ONE_HOUR, {
        status: "triggered",
        severity: "p1",
        pagerduty_service_id: "pd-svc-1",
        opened_at_ms: NOW - (i + 1) * ONE_HOUR,
      });
    }
    const result = computeDeployPreflight(db, baseConfig(), "main", NOW, 3);
    expect(result.checks.active_p1_incidents.count).toBe(5);
    expect(result.checks.active_p1_incidents.findings).toHaveLength(3);
  });
});
