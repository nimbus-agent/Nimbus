import { describe, expect, test } from "bun:test";
import {
  selectIncidentsOpened,
  selectIncidentsResolved,
  selectMergedPrs,
} from "../../src/agents/changelog-queries.ts";
import { createMemoryIndexDb } from "../../src/connectors/connector-sync-test-helpers.ts";
import {
  DAY,
  insertItem,
  mergedGithubMeta,
  NOW,
  scopedWindow,
  serviceConfig,
  W,
} from "./changelog-queries.test-helpers.ts";

describe("changelog queries against the real migrated schema", () => {
  test("selectIncidentsOpened scopes to the configured pagerduty_service_id", () => {
    const db = createMemoryIndexDb();
    const cfg = serviceConfig(); // pagerdutyServices: ["PD123"]
    insertItem(db, {
      id: "pagerduty:2",
      service: "pagerduty",
      type: "incident",
      title: "In scope",
      modifiedAt: NOW - DAY,
      meta: { opened_at_ms: NOW - DAY, pagerduty_service_id: "PD123" },
    });
    insertItem(db, {
      id: "pagerduty:3",
      service: "pagerduty",
      type: "incident",
      title: "Other service",
      modifiedAt: NOW - DAY,
      meta: { opened_at_ms: NOW - DAY, pagerduty_service_id: "PD999" },
    });

    const rows = selectIncidentsOpened(db, scopedWindow(cfg));
    expect(rows.map((r) => r.id)).toEqual(["pagerduty:2"]);
  });

  test("a scoped service with no PagerDuty services mapped matches nothing, not everything", () => {
    // The fail-closed case: an empty `IN ()` list is a SQL syntax error, and omitting the
    // clause entirely would silently widen a scoped query back to every service's incidents.
    const db = createMemoryIndexDb();
    const cfg = serviceConfig({ pagerdutyServices: [] });
    insertItem(db, {
      id: "pagerduty:4",
      service: "pagerduty",
      type: "incident",
      title: "Any incident",
      modifiedAt: NOW - DAY,
      meta: { opened_at_ms: NOW - DAY, pagerduty_service_id: "PD123" },
    });

    expect(selectIncidentsOpened(db, scopedWindow(cfg))).toEqual([]);
  });

  test("selectIncidentsResolved returns a resolved incident and excludes one that is not resolved", () => {
    const db = createMemoryIndexDb();
    insertItem(db, {
      id: "pagerduty:5",
      service: "pagerduty",
      type: "incident",
      title: "Resolved",
      modifiedAt: NOW - DAY,
      meta: { status: "resolved" },
    });
    insertItem(db, {
      id: "pagerduty:6",
      service: "pagerduty",
      type: "incident",
      title: "Still open",
      modifiedAt: NOW - DAY,
      meta: { status: "triggered" },
    });

    const rows = selectIncidentsResolved(db, W);
    expect(rows.map((r) => r.title)).toEqual(["Resolved"]);
    expect(rows[0]?.timeSource).toBe("index");
  });

  test("a resolved incident with resolved_at_ms is listed at that time as an event; a legacy row at modified_at as index", () => {
    const db = createMemoryIndexDb();
    insertItem(db, {
      id: "pagerduty:new",
      service: "pagerduty",
      type: "incident",
      title: "New",
      modifiedAt: NOW - DAY,
      meta: { status: "resolved", resolved_at_ms: NOW - 3 * DAY },
    });
    insertItem(db, {
      id: "pagerduty:legacy",
      service: "pagerduty",
      type: "incident",
      title: "Legacy",
      modifiedAt: NOW - 2 * DAY,
      meta: { status: "resolved" },
    });
    const rows = selectIncidentsResolved(db, W);
    expect(rows.map((r) => [r.id, r.timeSource, r.atMs])).toEqual([
      ["pagerduty:legacy", "index", NOW - 2 * DAY],
      ["pagerduty:new", "event", NOW - 3 * DAY],
    ]);
  });

  test("the window applies to resolved_at_ms: a touch inside the window does not admit an older resolution", () => {
    const db = createMemoryIndexDb();
    insertItem(db, {
      id: "pagerduty:old",
      service: "pagerduty",
      type: "incident",
      title: "Resolved long ago, touched yesterday",
      modifiedAt: NOW - DAY,
      meta: { status: "resolved", resolved_at_ms: NOW - 30 * DAY },
    });
    insertItem(db, {
      id: "pagerduty:late",
      service: "pagerduty",
      type: "incident",
      title: "Touched long ago, resolved yesterday",
      modifiedAt: NOW - 30 * DAY,
      meta: { status: "resolved", resolved_at_ms: NOW - DAY },
    });
    expect(selectIncidentsResolved(db, W).map((r) => r.id)).toEqual(["pagerduty:late"]);
  });

  test("selectIncidentsResolved scopes to the configured pagerduty_service_id", () => {
    const db = createMemoryIndexDb();
    const cfg = serviceConfig(); // pagerdutyServices: ["PD123"]
    insertItem(db, {
      id: "pagerduty:7",
      service: "pagerduty",
      type: "incident",
      title: "In scope",
      modifiedAt: NOW - DAY,
      meta: { status: "resolved", pagerduty_service_id: "PD123" },
    });
    insertItem(db, {
      id: "pagerduty:8",
      service: "pagerduty",
      type: "incident",
      title: "Other service",
      modifiedAt: NOW - DAY,
      meta: { status: "resolved", pagerduty_service_id: "PD999" },
    });

    const rows = selectIncidentsResolved(db, scopedWindow(cfg));
    expect(rows.map((r) => r.id)).toEqual(["pagerduty:7"]);
  });

  test("rows sharing a timestamp come back in a stable, id-ordered sequence", () => {
    // The comparator sorted on `atMs` alone, so a tie left the order to SQLite's unspecified
    // `SELECT` sequence — and `changelog.ts`'s `cap()` keeps the FIRST 50 rows of a category, so
    // with more than 50 sharing a timestamp (a bulk backfill, one pipeline's batch of deploys)
    // which entries a reader sees was arbitrary. `nimbus fleet digest` compares `findings_json`
    // between runs, so that instability surfaces as a change that never happened.
    const db = createMemoryIndexDb();
    const mergedAt = NOW - DAY;
    // Inserted in an order that is neither the id order nor its reverse, so a comparator
    // ignoring `id` cannot produce the expected sequence by accident.
    for (const id of ["github:c", "github:a", "github:d", "github:b"]) {
      insertItem(db, {
        id,
        service: "github",
        type: "pr",
        title: id,
        modifiedAt: NOW,
        meta: mergedGithubMeta(mergedAt),
      });
    }
    const ids = selectMergedPrs(db, W).map((r) => r.id);
    expect(ids).toEqual(["github:a", "github:b", "github:c", "github:d"]);
  });

  test("the id tiebreak never outranks recency", () => {
    // The tiebreak must be exactly that. If `id` were compared first — or the subtraction were
    // dropped — the newest entry would stop being the first one listed.
    const db = createMemoryIndexDb();
    insertItem(db, {
      id: "github:z",
      service: "github",
      type: "pr",
      title: "newest",
      modifiedAt: NOW,
      meta: mergedGithubMeta(NOW - DAY),
    });
    insertItem(db, {
      id: "github:a",
      service: "github",
      type: "pr",
      title: "older",
      modifiedAt: NOW,
      meta: mergedGithubMeta(NOW - 2 * DAY),
    });
    expect(selectMergedPrs(db, W).map((r) => r.id)).toEqual(["github:z", "github:a"]);
  });
});
