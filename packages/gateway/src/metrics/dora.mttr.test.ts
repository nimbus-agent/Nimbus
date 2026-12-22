import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mttr } from "./dora.ts";
import {
  baseConfig,
  freshDb,
  NOW,
  ONE_DAY,
  SINCE,
  setupDoraTests,
} from "./testing/dora.test-helpers.ts";

const { resetSeq, insertItem, insertIncident } = setupDoraTests();

// ---------------------------------------------------------------------------
// mttr
// ---------------------------------------------------------------------------
describe("mttr", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
    resetSeq();
  });
  afterEach(() => {
    db.close();
  });

  // The divergence guard. `changeFailureRate` deliberately attributes a still-burning incident,
  // because resolution status says nothing about whether a deploy caused one. MTTR is the
  // opposite case and must keep its `resolved` filter: it measures time-to-RESTORE, so an
  // unresolved incident has no duration to contribute and counting one would report a recovery
  // that has not happened. Nothing pinned this until the two selectors were split, which is
  // exactly when it became possible to break by accident.
  // IC2: the resolution time is `resolved_at_ms`, never the last touch. A note added days after the
  // fix moves `modified_at`; the measured duration must not move with it.
  test("measures from resolved_at_ms, not from modified_at (a later touch does not change MTTR)", () => {
    const cfg = baseConfig();
    const openedAt = NOW - 10 * ONE_DAY;
    for (let i = 0; i < 3; i++) {
      insertItem(db, "pagerduty", "incident", "Incident", NOW - ONE_DAY, {
        status: "resolved",
        pagerduty_service_id: "pd-svc-1",
        opened_at_ms: openedAt,
        resolved_at_ms: openedAt + 3_600_000,
      });
    }
    const result = mttr(db, cfg, NOW, SINCE);
    expect(result.value).toBe(3600);
    expect(result.gap).toBeNull();
  });

  test("the window bounds apply to resolved_at_ms: resolved before the window is out even when touched inside it", () => {
    const cfg = baseConfig();
    insertItem(db, "pagerduty", "incident", "Old", NOW - ONE_DAY, {
      status: "resolved",
      pagerduty_service_id: "pd-svc-1",
      opened_at_ms: NOW - 50 * ONE_DAY,
      resolved_at_ms: NOW - 49 * ONE_DAY,
    });
    const result = mttr(db, cfg, NOW, SINCE);
    expect(result.sample).toBe(0);
    expect(result.gap).toBe("low_sample");
  });

  test("a resolved row without resolved_at_ms is excluded and the gap says so", () => {
    const cfg = baseConfig();
    const openedAt = NOW - 10 * ONE_DAY;
    for (let i = 0; i < 3; i++) {
      insertIncident(db, "pd-svc-1", openedAt + 3_600_000, openedAt);
    }
    insertItem(db, "pagerduty", "incident", "Legacy", NOW - 2 * ONE_DAY, {
      status: "resolved",
      pagerduty_service_id: "pd-svc-1",
      opened_at_ms: NOW - 3 * ONE_DAY,
    });
    const result = mttr(db, cfg, NOW, SINCE);
    expect(result.sample).toBe(3);
    expect(result.value).toBe(3600);
    expect(result.gap).toBe("incomplete_resolution_data");
  });

  test("with only legacy rows the value is null and the gap is incomplete_resolution_data", () => {
    const cfg = baseConfig();
    insertItem(db, "pagerduty", "incident", "Legacy", NOW - 2 * ONE_DAY, {
      status: "resolved",
      pagerduty_service_id: "pd-svc-1",
      resolved_at_ms: "not a number",
    });
    const result = mttr(db, cfg, NOW, SINCE);
    expect(result.value).toBeNull();
    expect(result.gap).toBe("incomplete_resolution_data");
  });

  test("malformed metadata JSON does not raise", () => {
    const cfg = baseConfig();
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at) VALUES ('bad', 'pagerduty', 'incident', 'bad', 'x', ?, '{not json', ?)",
      [NOW - ONE_DAY, NOW - ONE_DAY],
    );
    expect(mttr(db, cfg, NOW, SINCE).sample).toBe(0);
  });

  test("ignores a still-burning incident, unlike changeFailureRate", () => {
    const cfg = baseConfig({ pagerdutyServices: ["pd-svc-1"] });
    insertItem(db, "pagerduty", "incident", "Still burning", NOW - ONE_DAY, {
      status: "acknowledged",
      pagerduty_service_id: "pd-svc-1",
      opened_at_ms: NOW - 2 * ONE_DAY,
    });
    const result = mttr(db, cfg, NOW, SINCE);
    expect(result.value).toBeNull();
    expect(result.sample).toBe(0);
  });

  test("returns no_pagerduty_mapping when pagerdutyServices is empty", () => {
    const cfg = baseConfig({ pagerdutyServices: [] });
    const result = mttr(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("no_pagerduty_mapping");
    expect(result.value).toBeNull();
    expect(result.unit).toBe("seconds_median");
    expect(result.sample).toBe(0);
  });

  test("returns low_sample when no resolved incidents", () => {
    const cfg = baseConfig();
    const result = mttr(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("low_sample");
    expect(result.value).toBeNull();
  });

  test("computes median MTTR for single incident", () => {
    const cfg = baseConfig();
    const openedAt = NOW - 2 * ONE_DAY;
    const resolvedAt = NOW - 2 * ONE_DAY + 3_600_000; // 1 hour TTR
    insertIncident(db, "pd-svc-1", resolvedAt, openedAt);
    const result = mttr(db, cfg, NOW, SINCE);
    expect(result.value).toBe(3600); // 1 hour in seconds
    expect(result.gap).toBe("low_sample"); // sample=1 < 3
    expect(result.sample).toBe(1);
  });

  test("computes median MTTR for odd number of incidents", () => {
    const cfg = baseConfig();
    // 3 incidents with TTRs: 1h, 2h, 3h → median = 2h = 7200s
    const ttrValues = [3_600_000, 7_200_000, 10_800_000];
    for (const ttr of ttrValues) {
      const openedAt = NOW - 10 * ONE_DAY;
      insertIncident(db, "pd-svc-1", openedAt + ttr, openedAt);
    }
    const result = mttr(db, cfg, NOW, SINCE);
    expect(result.value).toBe(7200);
    expect(result.gap).toBeNull(); // sample=3, no low_sample
    expect(result.sample).toBe(3);
  });

  test("computes median MTTR for even number of incidents (floor of avg)", () => {
    const cfg = baseConfig();
    // 4 incidents with TTRs sorted: 3600, 7200, 10800, 14400 → median = floor((7200+10800)/2) = 9000
    const ttrValues = [3_600_000, 7_200_000, 10_800_000, 14_400_000];
    for (const ttr of ttrValues) {
      const openedAt = NOW - 10 * ONE_DAY;
      insertIncident(db, "pd-svc-1", openedAt + ttr, openedAt);
    }
    const result = mttr(db, cfg, NOW, SINCE);
    expect(result.value).toBe(9000);
    expect(result.gap).toBeNull();
    expect(result.sample).toBe(4);
  });

  test("MTTR is floored to 0 when resolved_at < opened_at (data inconsistency)", () => {
    const cfg = baseConfig();
    const resolvedAt = NOW - 2 * ONE_DAY;
    // opened_at > resolved_at (negative TTR → clamped to 0)
    const openedAt = resolvedAt + 1_000_000;
    insertIncident(db, "pd-svc-1", resolvedAt, openedAt);
    const result = mttr(db, cfg, NOW, SINCE);
    expect(result.value).toBe(0);
  });

  test("low_sample gap when fewer than 3 incidents", () => {
    const cfg = baseConfig();
    insertIncident(db, "pd-svc-1", NOW - ONE_DAY, NOW - 2 * ONE_DAY);
    insertIncident(db, "pd-svc-1", NOW - 2 * ONE_DAY, NOW - 3 * ONE_DAY);
    const result = mttr(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("low_sample");
    expect(result.sample).toBe(2);
  });

  test("excludes incidents from non-matching pagerduty service", () => {
    const cfg = baseConfig({ pagerdutyServices: ["pd-svc-1"] });
    insertIncident(db, "pd-svc-OTHER", NOW - ONE_DAY, NOW - 2 * ONE_DAY);
    const result = mttr(db, cfg, NOW, SINCE);
    expect(result.gap).toBe("low_sample"); // no matching incidents
    expect(result.value).toBeNull();
  });
});
