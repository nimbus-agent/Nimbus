import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { gatherIncidents, STATUSPAGE_MAX_INCIDENTS } from "./incidents.ts";
import type { StatuspageOptions } from "./types.ts";

const NOW = Date.UTC(2026, 10, 16, 9, 0);

let db: Database;
beforeEach(() => {
  db = createMemoryIndexDb();
});
afterEach(() => db.close());

const opts: StatuspageOptions = { nowMs: NOW, serviceConfigs: new Map() };

function alert(id: string, metadata: Record<string, unknown>, title = "Disk full"): void {
  upsertIndexedItem(db, {
    service: "jira",
    type: "alert",
    externalId: id,
    title,
    modifiedAt: NOW,
    syncedAt: NOW,
    metadata,
  });
}

function jiraSynced(atMs: number): void {
  db.run(
    "INSERT INTO sync_state (connector_id, last_sync_at, next_sync_token, depth) VALUES ('jira', ?, NULL, 'full')",
    [atMs],
  );
}

describe("gatherIncidents", () => {
  test("says there is no data when neither source is indexed, and names both gaps", () => {
    const gaps: string[] = [];
    const out = gatherIncidents(db, opts, null, gaps);
    expect(out.status).toBe("no_data");
    expect(out.total).toBe(0);
    expect(gaps).toHaveLength(2);
  });

  test("a closed alert is not listed but still counts as indexed data", () => {
    alert("a", { status: "CLOSED" });
    const out = gatherIncidents(db, opts, null, []);
    expect(out.status).toBe("none_open");
    expect(out.sources.find((s) => s.source === "jsm")).toMatchObject({
      indexed: true,
      lastSyncMs: null,
      stale: false,
      open: 0,
    });
  });

  test("lists an alert with no status or opening time, after the dated ones and in ref order", () => {
    alert("undated-b", { alert_id: "bbb" });
    alert("undated-a", { alert_id: "aaa", opened_at_ms: "yesterday" });
    alert("old", { alert_id: "old", opened_at_ms: 1_000 });
    alert("new", { alert_id: "new", opened_at_ms: 2_000, priority: "P2" });
    const out = gatherIncidents(db, opts, null, []);
    expect(out.items.map((i) => i.ref)).toEqual(["new", "old", "aaa", "bbb"]);
    expect(out.items[0]).toMatchObject({ kind: "jsm_alert", severity: "P2", urgency: null });
    expect(out.items[0]).not.toHaveProperty("title");
  });

  test("a service filter keeps only alerts carrying one of its tags", () => {
    alert("tagged", { alert_id: "tagged", tags: ["Payments", 7] });
    alert("other", { alert_id: "other", tags: ["search"] });
    alert("untagged", { alert_id: "untagged", tags: "payments" });
    const filter = { pd: new Set<string>(), tags: new Set(["payments"]) };
    const out = gatherIncidents(db, { ...opts, titles: true }, filter, []);
    expect(out.items.map((i) => [i.ref, i.title])).toEqual([["tagged", "Disk full"]]);
  });

  test("calls out a source last synced more than six hours ago", () => {
    alert("a", {});
    jiraSynced(NOW - 7 * 3_600_000);
    const gaps: string[] = [];
    gatherIncidents(db, opts, null, gaps);
    expect(gaps).toContain(
      "Jira Service Management data was last synced more than 6 hours before this page was generated.",
    );
  });

  test("lists only the newest incidents and says how many were cut", () => {
    for (let i = 0; i <= STATUSPAGE_MAX_INCIDENTS; i += 1) {
      alert(`a${String(i)}`, { opened_at_ms: i });
    }
    const gaps: string[] = [];
    const out = gatherIncidents(db, opts, null, gaps);
    expect(out.total).toBe(STATUSPAGE_MAX_INCIDENTS + 1);
    expect(out.items).toHaveLength(STATUSPAGE_MAX_INCIDENTS);
    expect(out.items[0]?.openedAtMs).toBe(STATUSPAGE_MAX_INCIDENTS);
    expect(gaps).toContain("Only the newest 100 of 101 open incidents are listed.");
  });
});
