import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { upsertGraphEntity, upsertGraphRelation } from "../graph/relationship-graph.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import type { WatcherFiredPayload } from "../ipc/gateway-events.ts";
import {
  insertAlertFiredWatcher,
  insertSentryAlert,
  makeDb,
} from "./testing/watcher-engine.test-helpers.ts";
import { evaluateWatchersAfterSync, evaluateWatchersStartupCatchUp } from "./watcher-engine.ts";
import { insertWatcher, listWatchers } from "./watcher-store.ts";

function insertGraphPredicateWatcher(
  db: Database,
  name: string,
  graphPredicateJson: string,
  createdAt: number,
): string {
  return insertWatcher(db, {
    name,
    enabled: 1,
    condition_type: "alert_fired",
    condition_json: JSON.stringify({ filter: { service: "sentry" } }),
    action_type: "notify",
    action_json: "{}",
    created_at: createdAt,
    graph_predicate_json: graphPredicateJson,
  });
}

describe("watcher-engine", () => {
  test("evaluateWatchersAfterSync no-op when schema below v8", () => {
    const db = new Database(":memory:");
    let calls = 0;
    evaluateWatchersAfterSync(db, "pagerduty", Date.now(), () => {
      calls += 1;
    });
    expect(calls).toBe(0);
  });

  test("non-alert_fired condition does not notify", () => {
    const db = makeDb();
    const t0 = 1_700_000_000_000;
    insertWatcher(db, {
      name: "other",
      enabled: 1,
      condition_type: "custom",
      condition_json: "{}",
      action_type: "notify",
      action_json: "{}",
      created_at: t0,
    });
    let calls = 0;
    evaluateWatchersAfterSync(db, "pagerduty", t0 + 1, () => {
      calls += 1;
    });
    expect(calls).toBe(0);
  });

  test("invalid condition_json does not notify", () => {
    const db = makeDb();
    const t0 = 1_700_000_000_000;
    insertAlertFiredWatcher(db, "bad-json", "not-json", t0);
    let calls = 0;
    evaluateWatchersAfterSync(db, "pagerduty", t0 + 1, () => {
      calls += 1;
    });
    expect(calls).toBe(0);
  });

  test("service filter mismatch does not notify", () => {
    const db = makeDb();
    const t0 = 1_700_000_000_000;
    insertAlertFiredWatcher(
      db,
      "pd-only",
      JSON.stringify({ filter: { service: "pagerduty" } }),
      t0,
    );
    upsertIndexedItem(db, {
      service: "pagerduty",
      type: "alert",
      externalId: "a1",
      title: "cpu",
      modifiedAt: t0 + 5000,
      syncedAt: t0 + 5000,
    });
    let calls = 0;
    evaluateWatchersAfterSync(db, "datadog", t0 + 6000, () => {
      calls += 1;
    });
    expect(calls).toBe(0);
  });

  test("fires on new alert for synced service and updates watcher timestamps", () => {
    const db = makeDb();
    const t0 = 1_700_000_000_000;
    const wid = insertAlertFiredWatcher(
      db,
      "pd-alerts",
      JSON.stringify({ filter: { service: "pagerduty" } }),
      t0,
    );
    upsertIndexedItem(db, {
      service: "pagerduty",
      type: "alert",
      externalId: "inc-42",
      title: "High CPU",
      modifiedAt: t0 + 8000,
      syncedAt: t0 + 8000,
    });
    const bodies: string[] = [];
    const evalAt = t0 + 9000;
    evaluateWatchersAfterSync(db, "pagerduty", evalAt, (_title, body) => {
      const evDuring = db
        .query(`SELECT COUNT(*) as c FROM watcher_event WHERE watcher_id = ?`)
        .get(wid) as { c: number };
      expect(evDuring.c).toBe(1);
      bodies.push(body);
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("High CPU");
    expect(bodies[0]).toContain("pagerduty");

    const w = listWatchers(db).find((x) => x.id === wid);
    expect(w?.last_checked_at).toBe(evalAt);
    expect(w?.last_fired_at).toBe(evalAt);

    const evCount = db
      .query(`SELECT COUNT(*) as c FROM watcher_event WHERE watcher_id = ?`)
      .get(wid) as {
      c: number;
    };
    expect(evCount.c).toBe(1);
  });

  test("opts.onFired receives the real fire's payload from evaluateWatchersAfterSync", () => {
    // Drives `opts.onFired` through the PRODUCTION fire site inside `evaluateWatchersAfterSync`
    // (`watcher-engine.ts`), not a hand-built payload the test constructs and calls itself — the
    // shape this file's earlier `fired-event` test never actually exercised.
    const db = makeDb();
    const t0 = 1_701_000_000_000;
    const wid = insertAlertFiredWatcher(
      db,
      "pd-onfired",
      JSON.stringify({ filter: { service: "pagerduty" } }),
      t0,
    );
    upsertIndexedItem(db, {
      service: "pagerduty",
      type: "alert",
      externalId: "inc-99",
      title: "Disk full",
      modifiedAt: t0 + 8000,
      syncedAt: t0 + 8000,
    });
    const fired: WatcherFiredPayload[] = [];
    const evalAt = t0 + 9000;
    evaluateWatchersAfterSync(db, "pagerduty", evalAt, () => {}, { onFired: (p) => fired.push(p) });
    expect(fired).toHaveLength(1);
    expect(fired[0]?.watcherId).toBe(wid);
    expect(fired[0]?.name).toBe("pd-onfired");
    expect(fired[0]?.summary).toContain("Disk full");
    expect(fired[0]?.firedAt).toBe(evalAt);
  });

  test("omitted filter service matches any synced service", () => {
    const db = makeDb();
    const t0 = 2_700_000_000_000;
    insertAlertFiredWatcher(db, "any-svc", JSON.stringify({ filter: {} }), t0);
    upsertIndexedItem(db, {
      service: "sentry",
      type: "alert",
      externalId: "e1",
      title: "Error spike",
      modifiedAt: t0 + 1000,
      syncedAt: t0 + 1000,
    });
    const bodies: string[] = [];
    evaluateWatchersAfterSync(db, "sentry", t0 + 2000, (_t, b) => {
      bodies.push(b);
    });
    expect(bodies).toHaveLength(1);
  });

  test("startup catch-up evaluates without a prior sync event", () => {
    const db = makeDb();
    const t0 = 3_800_000_000_000;
    insertAlertFiredWatcher(db, "catch-up", JSON.stringify({ filter: { service: "sentry" } }), t0);
    upsertIndexedItem(db, {
      service: "sentry",
      type: "alert",
      externalId: "su-1",
      title: "Regression detected",
      modifiedAt: t0 + 4000,
      syncedAt: t0 + 4000,
    });
    const bodies: string[] = [];
    evaluateWatchersStartupCatchUp(db, t0 + 5000, (_t, b) => {
      bodies.push(b);
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("Regression");
  });

  test("opts.onFired receives the real fire's payload from evaluateWatchersStartupCatchUp", () => {
    // The SECOND entry point into `watcher-engine.ts`'s fire site. Both exports share one loop, but
    // each forwards `opts` to it on its own, so a test that only drives `evaluateWatchersAfterSync`
    // cannot prove the catch-up path still hands `onFired` through.
    const db = makeDb();
    const t0 = 3_801_000_000_000;
    const wid = insertAlertFiredWatcher(
      db,
      "catch-up-onfired",
      JSON.stringify({ filter: { service: "sentry" } }),
      t0,
    );
    upsertIndexedItem(db, {
      service: "sentry",
      type: "alert",
      externalId: "su-99",
      title: "Latency regression",
      modifiedAt: t0 + 4000,
      syncedAt: t0 + 4000,
    });
    const fired: WatcherFiredPayload[] = [];
    const evalAt = t0 + 5000;
    evaluateWatchersStartupCatchUp(db, evalAt, () => {}, { onFired: (p) => fired.push(p) });
    expect(fired).toHaveLength(1);
    expect(fired[0]?.watcherId).toBe(wid);
    expect(fired[0]?.name).toBe("catch-up-onfired");
    expect(fired[0]?.summary).toContain("Latency regression");
    expect(fired[0]?.firedAt).toBe(evalAt);
  });

  // Phase 10 IC2: `jira:alert` makes alert_fired live. A closed alert is a re-index of one that already
  // fired, so it must not fire again; an open one must.
  test("alert_fired fires for a new open jira:alert and not for a closed one", () => {
    const db = makeDb();
    const t0 = 4_100_000_000_000;
    insertAlertFiredWatcher(db, "jsm", JSON.stringify({ filter: { service: "jira" } }), t0);
    const insert = (id: string, status: string, at = t0 + 1000): void =>
      upsertIndexedItem(db, {
        service: "jira",
        type: "alert",
        externalId: id,
        title: id,
        modifiedAt: at,
        syncedAt: at,
        metadata: { status },
      });
    insert("closed-one", "closed");
    let calls = 0;
    evaluateWatchersAfterSync(db, "jira", t0 + 2000, () => {
      calls += 1;
    });
    expect(calls).toBe(0);
    insert("open-one", "open", t0 + 2500);
    evaluateWatchersAfterSync(db, "jira", t0 + 3000, () => {
      calls += 1;
    });
    expect(calls).toBe(1);
  });

  test("null filter in condition_json does not notify", () => {
    const db = makeDb();
    const t0 = 3_900_000_000_000;
    insertAlertFiredWatcher(db, "null-filter", JSON.stringify({ filter: null }), t0);
    insertSentryAlert(db, "nf-1", "null filter alert", t0);
    let calls = 0;
    evaluateWatchersAfterSync(db, "sentry", t0 + 2000, () => {
      calls += 1;
    });
    expect(calls).toBe(0);
  });

  test("array filter in condition_json does not notify", () => {
    const db = makeDb();
    const t0 = 3_950_000_000_000;
    insertAlertFiredWatcher(db, "array-filter", JSON.stringify({ filter: ["sentry"] }), t0);
    insertSentryAlert(db, "af-1", "array filter alert", t0);
    let calls = 0;
    evaluateWatchersAfterSync(db, "sentry", t0 + 2000, () => {
      calls += 1;
    });
    expect(calls).toBe(0);
  });

  test("invalid graph_predicate_json shape suppresses notify (fail-closed)", () => {
    const db = makeDb();
    const t0 = 3_970_000_000_000;
    insertGraphPredicateWatcher(
      db,
      "bad-predicate",
      JSON.stringify({
        relation: "not_a_real_relation",
        target: { type: "person", externalId: "gh:1" },
      }),
      t0,
    );
    insertSentryAlert(db, "bp-1", "bad predicate alert", t0);
    let calls = 0;
    evaluateWatchersAfterSync(
      db,
      "sentry",
      t0 + 2000,
      () => {
        calls += 1;
      },
      { graphConditionsEnabled: true },
    );
    expect(calls).toBe(0);
  });

  test("graph predicate filters alert matches — no match suppresses notify", () => {
    const db = makeDb();
    const t0 = 4_000_000_000_000;
    insertGraphPredicateWatcher(
      db,
      "graph-filtered",
      JSON.stringify({ relation: "owned_by", target: { type: "person", externalId: "gh:absent" } }),
      t0,
    );
    insertSentryAlert(db, "a1", "cpu", t0);
    let calls = 0;
    evaluateWatchersAfterSync(
      db,
      "sentry",
      t0 + 2000,
      () => {
        calls += 1;
      },
      { graphConditionsEnabled: true },
    );
    expect(calls).toBe(0);
  });

  test("graph predicate filters alert matches — matching edge fires notify", () => {
    const db = makeDb();
    const t0 = 4_100_000_000_000;
    insertGraphPredicateWatcher(
      db,
      "graph-matched",
      JSON.stringify({ relation: "owned_by", target: { type: "person", externalId: "gh:7" } }),
      t0,
    );
    insertSentryAlert(db, "a2", "oom", t0);
    const personId = upsertGraphEntity<string>(db, {
      type: "person",
      externalId: "gh:7",
      label: "Dev",
      service: "github",
    });
    const alertId = upsertGraphEntity(db, {
      type: "alert",
      externalId: "a2",
      label: "oom",
      service: "sentry",
    });
    upsertGraphRelation(db, personId, alertId, "authored", t0);

    let calls = 0;
    evaluateWatchersAfterSync(
      db,
      "sentry",
      t0 + 2000,
      () => {
        calls += 1;
      },
      { graphConditionsEnabled: true },
    );
    expect(calls).toBe(1);
  });

  test("graph predicate is ignored when graphConditionsEnabled = false", () => {
    const db = makeDb();
    const t0 = 4_200_000_000_000;
    insertGraphPredicateWatcher(
      db,
      "graph-disabled",
      JSON.stringify({ relation: "owned_by", target: { type: "person", externalId: "gh:absent" } }),
      t0,
    );
    insertSentryAlert(db, "a3", "disk", t0);
    let calls = 0;
    evaluateWatchersAfterSync(
      db,
      "sentry",
      t0 + 2000,
      () => {
        calls += 1;
      },
      { graphConditionsEnabled: false },
    );
    expect(calls).toBe(1);
  });
});
