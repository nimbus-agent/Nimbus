import { afterEach, describe, expect, test } from "bun:test";

import { DEFAULT_INCIDENT_CONFIG } from "../config/incident-toml.ts";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import { pruneIncidentRecordsWithBriefs } from "./incident-erasure.ts";
import { getByTriggerItem, listRecords, versionsOf } from "./incident-store.ts";
import { type AlertWorld, alertWorld, MIN, START } from "./testing/alert-world.test-helpers.ts";

const worlds: AlertWorld[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.db.close();
});
function world(over: Partial<ServiceConfig> = {}): AlertWorld {
  const w = alertWorld(over);
  worlds.push(w);
  return w;
}
/** With PagerDuty connected and linked to the service. */
function paged(): AlertWorld {
  const w = world();
  w.connect("pagerduty");
  return w;
}

describe("one record per outage", () => {
  test("an alert without a tool that could page opens its record at once", async () => {
    const w = world();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    expect(w.records()).toEqual([a]);
    expect(w.decision(a)).toMatchObject({ state: "own", recordItemId: a, recordMadeAtMs: START });
    expect(w.emitted).toHaveLength(1);
    await w.monitoringSync();
    expect(w.emitted).toHaveLength(1);
  });

  test("the page came first", async () => {
    const w = paged();
    const p = w.page("P", -5);
    await w.pagesSync();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    expect(w.records()).toEqual([p]);
    expect(w.decision(a)).toMatchObject({
      state: "joined",
      recordItemId: p,
      recordMadeAtMs: START,
    });
  });

  test("the page comes while the alert waits", async () => {
    const w = paged();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    expect(w.records()).toEqual([]);
    expect(w.decision(a)?.state).toBe("waiting");
    w.at(6);
    const p = w.page("P", 5);
    await w.pagesSync();
    expect(w.records()).toEqual([p]);
    expect(w.decision(a)).toMatchObject({ state: "joined", recordItemId: p });
    expect(w.emitted).toHaveLength(1);
  });

  test("no page: a record of its own once the pages were read 10 minutes later", async () => {
    const w = paged();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    w.at(9);
    await w.pagesSync();
    expect(w.records()).toEqual([]);
    w.at(11);
    await w.pagesSync();
    expect(w.records()).toEqual([a]);
  });

  test("a page after the decision keeps its own record", async () => {
    const w = paged();
    const a = w.alert("a", 0);
    w.at(11);
    await w.pagesSync();
    const p = w.page("LATE", 14);
    w.at(15);
    await w.pagesSync();
    expect(w.records()).toEqual([p, a].sort());
  });

  test("PagerDuty cannot be read: 30 minutes after Nimbus first saw the alert, by the timer", async () => {
    const w = paged();
    const a = w.alert("a", 0);
    w.at(4);
    await w.monitoringSync();
    await w.ticksUntil(32);
    expect(w.records()).toEqual([]);
    await w.ticksUntil(34);
    expect(w.records()).toEqual([a]);
  });

  test("a tool that is linked but not connected is not waited for", async () => {
    const w = world();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    expect(w.records()).toEqual([a]);
  });

  test("Jira Service Management is waited for too", async () => {
    const w = paged();
    w.connect("jira");
    w.alert("a", 0);
    w.at(12);
    await w.pagesSync("pagerduty");
    expect(w.records()).toEqual([]);
    await w.pagesSync("jira");
    expect(w.records()).toEqual(["prometheus:a"]);
  });

  test("a second alert 20 minutes later joins the first, one of another service does not", async () => {
    const w = world();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    w.at(20);
    const b = w.alert("b", 20);
    const c = w.alert("c", 20, { alertService: "unknown-thing" });
    await w.monitoringSync();
    expect(w.records()).toEqual([a, c]);
    expect(w.decision(b)).toMatchObject({ state: "joined", recordItemId: a });
  });

  test("an alert that joins while the page's record is being made is named in it soon after", async () => {
    const w = paged();
    const p = w.page("P", -1, { status: "resolved", resolvedAtMs: START });
    // Its evidence is gathered at once, its record is written a moment later.
    const making = w.engine.assembleNow(p);
    w.alert("a", 0);
    await w.monitoringSync();
    await making;
    await w.ticksUntil(2);
    expect(getByTriggerItem(w.db, p)?.markdown).toContain("Alerta on payments");
  });

  test("two alerts that arrive together: the earlier opens the record", async () => {
    const w = world();
    const late = w.alert("a-late", 3);
    const early = w.alert("z-early", 1);
    w.at(4);
    await w.monitoringSync();
    expect(w.records()).toEqual([early]);
    expect(w.decision(late)?.recordItemId).toBe(early);
  });

  test("a closed page's record stays closed when an alert joins it", async () => {
    const w = paged();
    const p = w.page("P", -20, { status: "resolved", resolvedAtMs: START - 10 * MIN });
    await w.pagesSync();
    w.alert("a", 0);
    await w.monitoringSync();
    expect(w.records()).toEqual([p]);
    expect(getByTriggerItem(w.db, p)).toMatchObject({ status: "closed", version: 2 });
    expect(listRecords(w.db, { open: true, limit: 10 })).toEqual([]);
  });
});

describe("a computer that slept", () => {
  /** The alert and the page of a night, read in the morning in either order. */
  async function morning(first: "pages" | "alerts", waitingBefore: boolean): Promise<AlertWorld> {
    const w = paged();
    if (waitingBefore) {
      w.alert("a", 0);
      await w.monitoringSync();
    }
    w.at(9 * 60);
    await w.engine.decide();
    const pages = async (): Promise<void> => {
      w.page("P", 5);
      await w.pagesSync();
    };
    if (first === "pages") await pages();
    if (!waitingBefore) w.alert("a", 0);
    await w.monitoringSync();
    if (first === "alerts") await pages();
    return w;
  }

  test.each([
    ["pages", false],
    ["alerts", false],
    ["pages", true],
    ["alerts", true],
  ] as const)("%s first, already waiting: %p", async (first, waitingBefore) => {
    const w = await morning(first, waitingBefore);
    expect(w.records()).toEqual(["pagerduty:P"]);
    expect(w.decision("prometheus:a")).toMatchObject({
      state: "joined",
      recordItemId: "pagerduty:P",
    });
  });

  test("the pages still cannot be read: its own record 10 minutes after waking up", async () => {
    const w = paged();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    w.at(9 * 60);
    await w.engine.decide();
    await w.ticksUntil(9 * 60 + 8);
    expect(w.records()).toEqual([]);
    await w.ticksUntil(9 * 60 + 10);
    expect(w.records()).toEqual([a]);
  });
});

describe("a clock that is set back", () => {
  test("by a little: the alert goes on waiting for the page", async () => {
    const w = paged();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    w.now -= 2_000;
    await w.engine.decide();
    expect(w.decision(a)?.state).toBe("waiting");
  });

  test("by a day: the wait begins anew and ends", async () => {
    const w = paged();
    w.at(24 * 60);
    w.boot();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    w.at(1);
    await w.engine.decide();
    expect(w.decision(a)).toMatchObject({ state: "waiting", createdAtMs: START + MIN });
    await w.ticksUntil(29);
    expect(w.decision(a)?.state).toBe("waiting");
    await w.ticksUntil(31);
    expect(w.records()).toEqual([a]);
  });

  test("a start with a clock that was ahead does not make an alert wait when that time comes", async () => {
    const w = paged();
    w.at(120);
    w.boot();
    w.at(0);
    await w.engine.decide();
    await w.ticksUntil(90);
    const a = w.alert("a", 90);
    await w.monitoringSync();
    await w.ticksUntil(120);
    expect(w.records()).toEqual([a]);
  });
});

describe("which alerts get a record", () => {
  test("not a warning, not staging, not a muted one; unknown muting does not hide one", async () => {
    const w = world();
    w.alert("warning", 0, { severity: "warning" });
    w.alert("staging", 0, { environment: "staging" });
    w.alert("muted", 0, { muted: "yes" });
    w.alert("nowhere", 0, { alertService: "x", environment: "staging" });
    await w.monitoringSync();
    expect(w.records()).toEqual([]);
    expect(w.decision("prometheus:muted")).toBeNull();
    const odd = w.alert("odd", 0, { muted: "unknown" });
    await w.monitoringSync();
    expect(w.records()).toEqual([odd]);
  });

  test("without a link the environment decides, in any spelling, and no name is production", async () => {
    const w = world();
    for (const [id, environment] of [
      ["a", ""],
      ["b", "Production"],
      ["c", "PROD"],
      ["d", "qa"],
    ] as const) {
      w.alert(id, 0, { alertService: "x", environment });
    }
    await w.monitoringSync();
    expect(w.records()).toEqual(["prometheus:a", "prometheus:b", "prometheus:c"]);
  });

  test("not one of an environment its service is not deployed to, whatever that one is called", async () => {
    const w = world({ deployEnvironments: ["live"] });
    w.alert("a", 0, { environment: "prod" });
    const live = w.alert("b", 0, { environment: "Live" });
    await w.monitoringSync();
    expect(w.records()).toEqual([live]);
  });

  test("a silence that ends and a changed setting still open one", async () => {
    const w = world();
    w.alert("a", 0, { muted: "yes" });
    w.alert("b", 100, { severity: "warning" });
    w.at(100);
    await w.monitoringSync();
    expect(w.records()).toEqual([]);
    w.alert("a", 0, { muted: "no" });
    w.incident = { ...DEFAULT_INCIDENT_CONFIG, severities: ["critical", "warning"] };
    await w.monitoringSync();
    expect(w.records()).toEqual(["prometheus:a", "prometheus:b"]);
  });

  test("not one that was old at the first read of the tool, or that began too long ago", async () => {
    const w = world();
    const old = w.alert("old", 0, { baseline: true });
    const day = 24 * 60;
    w.alert("weeks", -20 * day, { closedAtMs: START });
    w.alert("just-too-old", -7 * day - 1, { closedAtMs: START });
    await w.monitoringSync();
    expect(w.records()).toEqual([]);
    expect(w.decision(old)?.state).toBe("skipped");
    expect(w.decision("prometheus:weeks")).toBeNull();
  });

  test("one that was left out and fires again opens one, also when it was over at the upgrade", async () => {
    const w = world();
    const first = { baseline: true, openedExact: false };
    w.alert("read-late", 0, { ...first, closedAtMs: START + 5 * MIN });
    w.alert("upgrade", -90, { alertService: "", closedAtMs: START - 61 * MIN });
    w.at(20);
    await w.monitoringSync();
    expect(w.records()).toEqual([]);
    const a = w.alert("read-late", 0, { ...first, reopenedAtMs: START + 22 * MIN });
    const b = w.alert("upgrade", -90, { alertService: "", reopenedAtMs: START - 40 * MIN });
    w.at(24);
    await w.monitoringSync();
    expect(w.records()).toEqual([a, b]);
  });

  test("one that was left out, fires again and stops while it waits for a page still gets one", async () => {
    const w = paged();
    const first = { baseline: true, openedExact: false };
    const a = w.alert("a", -20, { ...first, closedAtMs: START - 10 * MIN });
    await w.pagesSync();
    await w.monitoringSync();
    expect(w.decision(a)?.state).toBe("skipped");
    // Longer after the first sight than anything waits: the wait begins anew.
    await w.ticksUntil(35);
    await w.pagesSync();
    const again = { ...first, reopenedAtMs: START + 34 * MIN };
    w.alert("a", -20, again);
    await w.monitoringSync();
    expect(w.decision(a)?.state).toBe("waiting");
    w.alert("a", -20, { ...again, closedAtMs: START + 36 * MIN });
    await w.ticksUntil(43);
    expect(w.decision(a)?.state).toBe("waiting");
    w.at(45);
    await w.pagesSync();
    expect(w.records()).toEqual([a]);
  });

  test("a warning somebody looked at does not swallow a later critical alert", async () => {
    const w = world();
    const warning = w.alert("w", 0, { severity: "warning" });
    await w.engine.assembleNow(warning);
    expect(w.records()).toEqual([warning]);
    w.at(10);
    const critical = w.alert("c", 10);
    await w.monitoringSync();
    expect(w.records()).toEqual([critical, warning]);
  });

  test("switched off, or a demo: nothing", async () => {
    const w = world();
    w.alert("a", 0);
    w.incident = { ...DEFAULT_INCIDENT_CONFIG, enabled: false };
    await w.monitoringSync();
    await w.engine.decide();
    w.incident = DEFAULT_INCIDENT_CONFIG;
    w.demo = true;
    w.boot();
    await w.engine.decide();
    expect(w.records()).toEqual([]);
  });
});

describe("a nimbus.toml with a service block that cannot be read", () => {
  test("nothing is decided until it can be read again; pages still get their record", async () => {
    const w = paged();
    const a = w.alert("a", 0);
    w.broken = true;
    await w.monitoringSync();
    await w.ticksUntil(40);
    expect(w.decision(a)).toBeNull();
    expect(w.warnings).toContain("incident engine: could not decide about alerts");
    const p = w.page("P", 3);
    await w.pagesSync();
    expect(w.records()).toEqual([p]);
    w.broken = false;
    await w.engine.decide();
    expect(w.decision(a)).toMatchObject({ state: "joined", recordItemId: p });
    expect(w.records()).toEqual([p]);
  });

  test("a record that was decided on before is still made", async () => {
    const w = world();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    w.db.run("DELETE FROM incident_record");
    w.db.run("UPDATE incident_alert_decision SET record_made_at_ms = NULL");
    w.broken = true;
    await w.engine.decide();
    expect(w.records()).toEqual([a]);
  });

  test("somebody who asks for a record of its own gets one all the same", async () => {
    const w = paged();
    const a = w.alert("a", 0);
    w.broken = true;
    await w.engine.assembleNow(a, { own: true });
    expect(w.records()).toEqual([a]);
  });
});

test("a store without the time of the upgrade leaves no alert out", async () => {
  const w = world();
  w.db.run("DELETE FROM _meta WHERE key = 'incident_alert_decisions_since_ms'");
  const a = w.alert("a", -2000, { closedAtMs: START - 1900 * MIN });
  await w.monitoringSync();
  expect(w.records()).toEqual([a]);
});

describe("what lasts", () => {
  test("a stop between the decision and the record: the record comes after the start", async () => {
    const w = world();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    w.db.run("DELETE FROM incident_record");
    w.db.run("UPDATE incident_alert_decision SET record_made_at_ms = NULL");
    w.boot();
    await w.engine.decide();
    expect(w.records()).toEqual([a]);
  });

  test("a record that retention deleted does not come back, also after a start", async () => {
    const w = world();
    w.alert("a", 0);
    await w.monitoringSync();
    pruneIncidentRecordsWithBriefs(w.db, Number.MAX_SAFE_INTEGER);
    await w.monitoringSync();
    w.boot();
    await w.engine.decide();
    expect(w.records()).toEqual([]);
  });

  test("an item that left the index is forgotten, not tried for ever", async () => {
    const w = paged();
    const p = w.page("P", 0);
    await w.pagesSync();
    w.alert("a", 0);
    await w.monitoringSync();
    w.db.run("UPDATE incident_alert_decision SET record_made_at_ms = NULL");
    w.db.run("DELETE FROM item WHERE id = ?", [p]);
    await w.engine.decide();
    expect(w.decision("prometheus:a")).toMatchObject({ state: "joined", recordItemId: null });
  });

  test("50 alerts without a service at once: 20 records per step, the oldest first", async () => {
    const w = world();
    for (let i = 0; i < 50; i += 1) {
      w.alert(`n${String(i).padStart(2, "0")}`, -i, { alertService: "x" });
    }
    await w.monitoringSync();
    expect(w.records()).toHaveLength(20);
    expect(w.records()).toContain("prometheus:n49");
    await w.engine.decide();
    await w.engine.decide();
    expect(w.records()).toHaveLength(50);
  });

  test("300 waiting and 300 joined alerts do not hide a new one", async () => {
    const w = world();
    const first = w.alert("first", 0);
    await w.monitoringSync();
    for (let i = 0; i < 300; i += 1) w.alert(`joined${String(i)}`, 1);
    w.connect("pagerduty");
    for (let i = 0; i < 300; i += 1) w.alert(`waits${String(i)}`, 40);
    w.at(40);
    await w.monitoringSync();
    expect(w.records()).toEqual([first]);
    const last = w.alert("zz-new", 40, { alertService: "x" });
    await w.monitoringSync();
    expect(w.records()).toEqual([first, last]);
    expect(w.warnings).toEqual([]);
  }, 20_000);

  test("both tools finish at the same moment: one record", async () => {
    const w = paged();
    w.alert("a", 0);
    w.page("P", 1);
    w.at(12);
    await Promise.all([w.monitoringSync(), w.pagesSync(), w.engine.decide(), w.engine.decide()]);
    expect(w.records()).toEqual(["pagerduty:P"]);
    await w.engine.idle();
  });

  test("a late page's record makes the alert's record look again", async () => {
    const w = paged();
    const a = w.alert("a", 0);
    w.at(12);
    await w.pagesSync();
    const before = getByTriggerItem(w.db, a)?.checked_at_ms;
    w.at(14);
    w.page("P", 13);
    await w.pagesSync();
    expect(before).toBe(START + 12 * MIN);
    expect(getByTriggerItem(w.db, a)?.checked_at_ms).toBe(START + 14 * MIN);
  });
});

describe("an owner asks for the record of an alert", () => {
  test("one that joined: the record it joined, also when that one has to be made", async () => {
    const w = paged();
    const p = w.page("P", 0);
    await w.pagesSync();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    pruneIncidentRecordsWithBriefs(w.db, Number.MAX_SAFE_INTEGER);
    expect(await w.engine.assembleNow(a)).toMatchObject({ outcome: "created", triggerItemId: p });
    expect(w.records()).toEqual([p]);
  });

  test("asked for its own: it gets one and keeps it", async () => {
    const w = paged();
    w.page("P", 0);
    await w.pagesSync();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    expect(await w.engine.assembleNow(a, { own: true })).toMatchObject({ triggerItemId: a });
    await w.monitoringSync();
    expect(w.decision(a)).toMatchObject({ state: "own", recordItemId: a });
    expect(w.records()).toEqual(["pagerduty:P", a]);
  });

  test("one that waits gets its own; one nobody decided on follows the rule first", async () => {
    const w = paged();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    expect(await w.engine.assembleNow(a)).toMatchObject({ triggerItemId: a });
    const p = w.page("P", 60);
    w.at(60);
    const b = w.alert("b", 60);
    expect(await w.engine.assembleNow(b)).toMatchObject({ triggerItemId: p });
    const c = w.alert("c", 200);
    expect(await w.engine.assembleNow(c)).toMatchObject({ triggerItemId: c });
  });

  test("the page it joined left the index: its own", async () => {
    const w = paged();
    const p = w.page("P", 0);
    await w.pagesSync();
    const a = w.alert("a", 0);
    await w.monitoringSync();
    w.db.run("DELETE FROM item WHERE id = ?", [p]);
    expect(await w.engine.assembleNow(a)).toMatchObject({ outcome: "created", triggerItemId: a });
  });

  test("while the step runs: one decision, one record", async () => {
    const w = world();
    const a = w.alert("a", 0);
    await Promise.all([w.monitoringSync(), w.engine.assembleNow(a), w.engine.assembleNow(a)]);
    expect(w.records()).toEqual([a]);
    expect(versionsOf(w.db, getByTriggerItem(w.db, a)?.id ?? "")).toHaveLength(1);
  });
});
