import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "../connectors/connector-sync-test-helpers.ts";
import { syncPagerdutyIncidentItems } from "../connectors/pagerduty-sync.ts";
import { deleteItemByPrimaryKey } from "./item-store.ts";
import {
  type HandoffServiceBinding,
  handoffServiceIds,
  queryOncallHandoff,
} from "./oncall-handoff-query.ts";
import {
  alert,
  codes,
  HOUR,
  iso,
  NOW,
  pd,
  SVC,
  shift,
} from "./testing/oncall-handoff-query.test-helpers.ts";
import { replaceWorkSnapshotRows } from "./work-snapshot-store.ts";

const OTHER = "PSVC2";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});
function db(): Database {
  const d = createMemoryIndexDb();
  dbs.push(d);
  return d;
}

const CHECKOUT: HandoffServiceBinding = {
  serviceId: "checkout",
  pagerdutyServices: [SVC],
  jsmAlertTags: ["checkout"],
  incidentWindowMinutes: 60,
};

function deployment(d: Database, id: string, startedAtMs: number, serviceId = "checkout"): void {
  d.run(
    `INSERT INTO item (id, service, type, external_id, title, url, modified_at, author_id, metadata, synced_at)
     VALUES (?, 'github_actions', 'ci_run', ?, ?, NULL, ?, NULL, NULL, ?)`,
    [id, id, `Deploy ${id}`, startedAtMs, NOW],
  );
  d.run(
    `INSERT INTO deployment_items
       (id, provider, nimbus_service_id, environment, sha, ref, started_at_ms, finished_at_ms,
        conclusion, workflow_url, ci_run_external_id, created_at)
     VALUES (?, 'github-actions', ?, 'prod', 'abc', 'refs/heads/main', ?, ?, 'success', NULL, NULL, ?)`,
    [id, serviceId, startedAtMs, startedAtMs + 60_000, NOW],
  );
}

describe("queryOncallHandoff: service filter", () => {
  test("keeps only the service's incidents and alerts; an unknown service is no_match", () => {
    const d = db();
    pd(d, { id: "IN", status: "triggered", createdAt: NOW - HOUR }, NOW - HOUR);
    pd(d, { id: "OUT", status: "triggered", createdAt: NOW - HOUR, service: OTHER }, NOW - HOUR);
    alert(
      d,
      { id: "TAGGED", status: "open", createdAt: NOW - HOUR, tags: ["Checkout"] },
      NOW - HOUR,
    );
    alert(d, { id: "UNTAGGED", status: "open", createdAt: NOW - HOUR }, NOW - HOUR);
    const r = queryOncallHandoff(d, {
      nowMs: NOW,
      service: "checkout",
      serviceConfigs: [CHECKOUT],
      zone: "UTC",
    });
    expect(r.stillOpen.items.map((o) => o.itemId).sort()).toEqual(["jira:TAGGED", "pagerduty:IN"]);

    const byPd = queryOncallHandoff(d, {
      nowMs: NOW,
      service: SVC,
      serviceConfigs: [CHECKOUT],
      zone: "UTC",
    });
    expect(byPd.status).toBe("ok");

    const none = queryOncallHandoff(d, {
      nowMs: NOW,
      service: "nope",
      serviceConfigs: [CHECKOUT],
      zone: "UTC",
    });
    expect(none.status).toBe("no_match");
    expect(none.known).toEqual(["checkout"]);
  });
});

describe("queryOncallHandoff: deployments and the watch-list", () => {
  test("a deployment followed by an incident of the same service is flagged; others are not", () => {
    const d = db();
    deployment(d, "dep-bad", NOW - 3 * HOUR);
    deployment(d, "dep-fine", NOW - 6 * HOUR);
    deployment(d, "dep-other", NOW - 3 * HOUR, "payments");
    pd(
      d,
      { id: "AFTER", status: "triggered", createdAt: NOW - 3 * HOUR + 20 * 60_000 },
      NOW - HOUR,
    );
    pd(
      d,
      {
        id: "UNRELATED",
        status: "triggered",
        createdAt: NOW - 3 * HOUR + 20 * 60_000,
        service: OTHER,
      },
      NOW - HOUR,
    );
    const r = queryOncallHandoff(d, { nowMs: NOW, serviceConfigs: [CHECKOUT], zone: "UTC" });
    expect(r.deployments.total).toBe(3);
    expect(r.watch.deploysWithIncidents.items).toHaveLength(1);
    const hit = r.watch.deploysWithIncidents.items[0];
    expect(hit?.deployment.id).toBe("dep-bad");
    expect(hit?.items.map((i) => [i.itemId, i.stillOpen])).toEqual([["pagerduty:AFTER", true]]);
  });

  test("deployments with no service bindings are listed, and the missing check is disclosed", () => {
    const d = db();
    deployment(d, "dep-1", NOW - HOUR);
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.deployments.total).toBe(1);
    expect(codes(r)).toContain("no_service_bindings");
    expect(codes(r)).not.toContain("no_deployments_indexed");
  });

  test("assigned work due within 24 hours of the window end, overdue included", () => {
    const d = db();
    const jira = syncTestContext(d, EMPTY_NIMBUS_VAULT, "jira");
    const put = (key: string, dueIso: string): void => {
      jira.upsertItem({
        service: "jira",
        type: "issue",
        externalId: key,
        title: `Ticket ${key}`,
        body: "",
        url: null,
        canonicalUrl: null,
        modifiedAt: NOW,
        authorId: null,
        metadata: { key, due_at_ms: Date.parse(dueIso) },
        pinned: false,
        syncedAt: NOW,
      });
    };
    put("T-1", "2027-01-15T00:00:00Z"); // date-only due today -> ends 2027-01-16 00:00 UTC: due soon
    put("T-2", "2027-01-14T00:00:00Z"); // ended 2027-01-15 00:00 UTC: overdue
    put("T-3", "2027-01-20T00:00:00Z"); // later
    replaceWorkSnapshotRows(d, "jira", "assigned", ["T-1", "T-2", "T-3"], NOW);
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.watch.due.items.map((x) => [x.title, x.overdue])).toEqual([
      ["Ticket T-2", true],
      ["Ticket T-1", false],
    ]);
    expect(codes(r)).not.toContain("work_snapshot_empty");
  });
});

describe("queryOncallHandoff: edge cases", () => {
  test("an incident with no provider open time is opened at its observation, and sorts last when open", () => {
    const d = db();
    syncPagerdutyIncidentItems(
      syncTestContext(d, EMPTY_NIMBUS_VAULT, "pagerduty"),
      [{ id: "NOTIME", title: "No time", status: "triggered", service: { id: SVC } }],
      "",
      NOW - HOUR,
      new Map(),
    );
    pd(d, { id: "TIMED", status: "triggered", createdAt: NOW - 20 * HOUR }, NOW - 2 * HOUR);
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.events.items.map((e) => [e.itemId, e.kind, e.atBasis])).toEqual([
      ["pagerduty:NOTIME", "opened", "observed"],
    ]);
    expect(r.stillOpen.items.map((o) => o.itemId)).toEqual(["pagerduty:TIMED", "pagerduty:NOTIME"]);
  });

  test("an item removed upstream is listed by id, and a service filter drops history it cannot place", () => {
    const d = db();
    pd(d, { id: "GONE", status: "triggered", createdAt: NOW - 3 * HOUR }, NOW - 3 * HOUR);
    deleteItemByPrimaryKey(d, "pagerduty:GONE", NOW - HOUR);
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    const removed = r.events.items.find((e) => e.kind === "removed");
    expect(removed).toMatchObject({ itemId: "pagerduty:GONE", title: "pagerduty:GONE" });
    const scoped = queryOncallHandoff(d, {
      nowMs: NOW,
      service: "checkout",
      serviceConfigs: [CHECKOUT],
      zone: "UTC",
    });
    expect(scoped.events.items).toEqual([]);
  });

  test("severity and urgency changes are state changes; resolver noise is not", () => {
    const d = db();
    pd(d, { id: "S", status: "triggered", createdAt: NOW - 3 * HOUR }, NOW - 3 * HOUR);
    syncPagerdutyIncidentItems(
      syncTestContext(d, EMPTY_NIMBUS_VAULT, "pagerduty"),
      [
        {
          id: "S",
          title: "Incident S",
          status: "triggered",
          urgency: "low",
          created_at: iso(NOW - 3 * HOUR),
          service: { id: SVC },
          priority: { name: "P1" },
        },
      ],
      "",
      NOW - HOUR,
      new Map(),
    );
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.events.items.filter((e) => e.kind === "state_changed").map((e) => e.key)).toEqual([
      "urgency",
    ]);
  });

  test("a row with unreadable metadata is skipped, not a throw", () => {
    const d = db();
    d.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, metadata)
       VALUES ('pagerduty:BAD', 'pagerduty', 'incident', 'BAD', 't', 1, 1, 'not json')`,
    );
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.stillOpen.total).toBe(0);
    expect(codes(r)).toContain("no_incident_data");
  });

  test("work without a due date, or an item that vanished from the index, is skipped", () => {
    const d = db();
    const jira = syncTestContext(d, EMPTY_NIMBUS_VAULT, "jira");
    jira.upsertItem({
      service: "jira",
      type: "issue",
      externalId: "T-9",
      title: "No due",
      body: "",
      url: null,
      canonicalUrl: null,
      modifiedAt: NOW,
      authorId: null,
      metadata: { key: "T-9" },
      pinned: false,
      syncedAt: NOW,
    });
    replaceWorkSnapshotRows(d, "jira", "assigned", ["T-9"], NOW);
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.watch.due.total).toBe(0);
    expect(codes(r)).not.toContain("work_snapshot_empty");
    const past = queryOncallHandoff(d, { nowMs: NOW, untilMs: NOW - 2 * HOUR, zone: "UTC" });
    expect(codes(past)).toContain("work_snapshot_current");
  });

  test("a service lookup the shift reader cannot match still shows the owner's own shift", () => {
    const d = db();
    shift(d);
    const r = queryOncallHandoff(d, {
      nowMs: NOW,
      service: "checkout",
      serviceConfigs: [{ ...CHECKOUT, pagerdutyServices: [SVC] }],
      zone: "UTC",
    });
    expect(r.shift.mine).toHaveLength(1);
    const other = queryOncallHandoff(d, {
      nowMs: NOW,
      service: "OTHERSVC",
      serviceConfigs: [{ ...CHECKOUT, serviceId: "OTHERSVC", pagerdutyServices: ["PX"] }],
      zone: "UTC",
    });
    expect(other.status).toBe("ok");
    expect(other.shift.mine).toHaveLength(1);
    expect(other.window.basis).toBe("own_shift");
  });
});

describe("handoffServiceIds (IC9a)", () => {
  const cfg = (serviceId: string, pagerdutyServices: string[]): HandoffServiceBinding => ({
    serviceId,
    pagerdutyServices,
    jsmAlertTags: [],
    incidentWindowMinutes: 60,
  });
  const configs = [cfg("checkout", ["P1"]), cfg("search", ["P2"])];

  test("no service is no filter; an id, a PagerDuty id and an unknown name resolve like the item lanes", () => {
    expect(handoffServiceIds(undefined, configs)).toBeNull();
    expect([...(handoffServiceIds(" Checkout ", configs) as Set<string>)]).toEqual(["checkout"]);
    expect([...(handoffServiceIds("p2", configs) as Set<string>)]).toEqual(["search"]);
    expect(handoffServiceIds("billing", configs)).toBe("no_match");
  });
});
