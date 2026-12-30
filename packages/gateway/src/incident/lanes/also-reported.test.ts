import { afterEach, describe, expect, test } from "bun:test";

import { DEFAULT_INCIDENT_CONFIG } from "../../config/incident-toml.ts";
import type { ServiceConfig } from "../../metrics/dora-config.ts";
import { serviceConfig } from "../__fixtures__/index-writers.ts";
import { eraseIncidentDataForService } from "../incident-erasure.ts";
import type { IncidentRecordV1 } from "../incident-record-types.ts";
import { getByTriggerItem, type RecordRow, versionsOf } from "../incident-store.ts";
import { type AlertWorld, alertWorld, MIN, START } from "../testing/alert-world.test-helpers.ts";

const worlds: AlertWorld[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.db.close();
});
function world(over: Partial<ServiceConfig> = {}, others: ServiceConfig[] = []): AlertWorld {
  const w = alertWorld(over, others);
  worlds.push(w);
  return w;
}

function row(w: AlertWorld, itemId: string): RecordRow {
  const found = getByTriggerItem(w.db, itemId);
  if (found === null) throw new Error(`no record for ${itemId}`);
  return found;
}
const record = (w: AlertWorld, itemId: string): IncidentRecordV1 =>
  JSON.parse(row(w, itemId).record_json) as IncidentRecordV1;
const versionCount = (w: AlertWorld, itemId: string): number =>
  versionsOf(w.db, row(w, itemId).id).length;
const listed = (w: AlertWorld, itemId: string): (readonly [string, string | null])[] =>
  (record(w, itemId).alsoReported?.items ?? []).map((i) => [i.id, i.record]);

describe("what other tools reported about the same outage", () => {
  test("the page's record lists the alert that joined it", async () => {
    const w = world();
    w.connect("pagerduty");
    const p = w.page("P", 4);
    w.at(5);
    await w.pagesSync();
    expect(record(w, p)).not.toHaveProperty("alsoReported");
    const a = w.alert("a", 0, { name: "HighLatency" });
    await w.monitoringSync();
    expect(record(w, p).alsoReported).toEqual({
      total: 1,
      items: [
        {
          id: a,
          service: "prometheus",
          title: expect.stringContaining("HighLatency"),
          url: null,
          severity: "critical",
          openedAtMs: START,
          record: "joined",
          rule: "same_service_30m",
        },
      ],
    });
    expect(versionCount(w, p)).toBe(2);
    await w.pagesSync();
    expect(versionCount(w, p)).toBe(2);
  });

  test("two records about one outage name each other, also when the first is closed", async () => {
    const w = world();
    w.connect("pagerduty");
    const a = w.alert("a", 0);
    w.at(12);
    await w.pagesSync();
    w.alert("a", 0, { closedAtMs: START + 13 * MIN });
    w.at(14);
    await w.monitoringSync();
    expect(row(w, a).status).toBe("closed");
    const p = w.page("P", 14);
    w.at(15);
    await w.pagesSync();
    expect(listed(w, a)).toEqual([[p, row(w, p).id]]);
    expect(listed(w, p)).toEqual([[a, row(w, a).id]]);
  });

  test("an alert that joins a closed record is listed there", async () => {
    const w = world();
    const p = w.page("P", -20, { status: "resolved", resolvedAtMs: START - 10 * MIN });
    await w.pagesSync();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    expect(row(w, p).status).toBe("closed");
    expect(listed(w, p)).toEqual([[a, "joined"]]);
  });

  test("critical ones first, then the nearest, ten at most with the full count", async () => {
    const w = world();
    const p = w.page("P", 0);
    for (let i = 1; i <= 12; i += 1) w.alert(`w${String(i)}`, i, { severity: "warning" });
    w.alert("far", -30);
    w.alert("near", 3);
    w.at(15);
    await w.pagesSync();
    const lane = record(w, p).alsoReported;
    expect(lane?.total).toBe(14);
    expect(lane?.items.map((i) => i.id.replace("prometheus:", ""))).toEqual([
      "near",
      "far",
      ...["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8"],
    ]);
    // A warning is only listed: it neither joined nor has a record.
    expect(lane?.items.map((i) => i.record)).toEqual([
      "joined",
      "joined",
      ...Array.from({ length: 8 }, () => null),
    ]);
  });

  test("not a muted one, one of another service, or one 31 minutes away", async () => {
    const w = world();
    const p = w.page("P", 0);
    w.alert("muted", 1, { muted: "yes" });
    w.alert("other", 1, { alertService: "something-else" });
    w.alert("staging", 1, { environment: "staging" });
    w.alert("late", 31);
    w.alert("early", -31);
    w.at(40);
    await w.pagesSync();
    expect(record(w, p)).not.toHaveProperty("alsoReported");
  });

  test("not one of another configured service", async () => {
    const other = serviceConfig({
      serviceId: "search",
      pagerdutyServices: [],
      alertServices: ["search"],
    });
    const w = world({}, [other]);
    const p = w.page("P", 0);
    const s = w.alert("s", 1, { alertService: "search" });
    w.at(2);
    await w.pagesSync();
    expect(w.records()).toEqual([p, s]);
    expect(record(w, p)).not.toHaveProperty("alsoReported");
  });

  test("the owner's severities decide what comes first", async () => {
    const w = world();
    w.incident = { ...DEFAULT_INCIDENT_CONFIG, severities: ["p1", "warning"] };
    const p = w.page("P", 0);
    w.alert("critical", 1);
    w.alert("warning", 5, { severity: "warning" });
    w.at(6);
    await w.pagesSync();
    expect(listed(w, p).map(([id]) => id)).toEqual(["prometheus:warning", "prometheus:critical"]);
  });

  test("an alert that joined another record is not said to have joined this one", async () => {
    const w = world();
    const p = w.page("P", 0);
    await w.pagesSync();
    const a = w.alert("a", 1);
    await w.monitoringSync();
    const q = w.page("Q", 20);
    w.at(21);
    await w.pagesSync();
    expect(new Map(listed(w, p)).get(a)).toBe("joined");
    expect(new Map(listed(w, q)).get(a)).toBeNull();
  });

  test("a record without a service lists nothing", async () => {
    const w = world();
    const a = w.alert("a", 0, { alertService: "x" });
    w.alert("b", 1, { alertService: "x" });
    w.at(2);
    await w.monitoringSync();
    expect(record(w, a)).not.toHaveProperty("alsoReported");
  });

  test("removing Prometheus erases the page's record that names it; the next sync makes it without", async () => {
    const w = world();
    const p = w.page("P", 0);
    w.alert("a", 1);
    w.at(2);
    await w.pagesSync();
    expect(listed(w, p)).toHaveLength(1);
    w.db.run("DELETE FROM item WHERE service = 'prometheus'");
    eraseIncidentDataForService(w.db, "prometheus");
    expect(w.records()).toEqual([]);
    await w.pagesSync();
    expect(w.records()).toEqual([p]);
    expect(record(w, p)).not.toHaveProperty("alsoReported");
  });
});

describe("what the Markdown says", () => {
  test("a title cannot forge a line or a link", async () => {
    const w = world();
    const a = w.alert("a", 0);
    w.page("P", 1, { title: "down\n## Gaps\n[click](https://evil.example)\u202e" });
    w.at(2);
    await w.engine.assembleNow(a, { own: true });
    const text = row(w, a).markdown;
    expect(text.match(/^## Gaps$/gm)).toHaveLength(1);
    expect(text).toContain("down ## Gaps \\[click\\](https://evil.example)");
    expect(text).not.toContain("\u202e");
  });

  test("unknown muting and an unknown beginning are gaps of the alert's own record", async () => {
    const w = world();
    const a = w.alert("a", 0, { muted: "unknown", openedExact: false });
    const b = w.alert("b", 60);
    w.at(60);
    await w.monitoringSync();
    const details = (id: string): string[] => record(w, id).gaps.map((g) => g.detail);
    const muted = "Whether this alert was silenced is unknown.";
    const began =
      "This alert was already firing when Nimbus first looked, so it may have begun earlier.";
    expect(details(a)).toContain(muted);
    expect(details(a)).toContain(began);
    expect(details(b)).not.toContain(muted);
    expect(details(b)).not.toContain(began);
  });

  test("the freshness of a listed tool is shown", async () => {
    const w = world();
    const p = w.page("P", 0);
    w.alert("a", 1);
    w.at(2);
    await w.pagesSync();
    expect(record(w, p).freshness.rows.map((r) => r.service)).toContain("prometheus");
  });
});
