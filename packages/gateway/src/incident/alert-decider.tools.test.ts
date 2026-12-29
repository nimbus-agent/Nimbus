import { afterEach, describe, expect, test } from "bun:test";

import { eraseIncidentDataForService } from "./incident-erasure.ts";
import { getByTriggerItem } from "./incident-store.ts";
import { type AlertWorld, alertWorld } from "./testing/alert-world.test-helpers.ts";

const worlds: AlertWorld[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.db.close();
});
function world(): AlertWorld {
  const w = alertWorld();
  worlds.push(w);
  return w;
}

describe.each(["grafana", "datadog"] as const)(
  "%s's alerts are decided on like Prometheus'",
  (tool) => {
    test("a severe one opens its own record, a warning and a muted one do not", async () => {
      const w = world();
      const a = w.alert("a", 0, { tool });
      w.alert("b", 0, { tool, severity: "warning", alertService: "x" });
      w.alert("c", 0, { tool, muted: "yes", alertService: "y" });
      await w.monitoringSync(tool);
      expect(w.records()).toEqual([a]);
    });

    test("P1 opens one too, P2 does not", async () => {
      const w = world();
      const a = w.alert("a", 0, { tool, severity: "P1" });
      w.alert("b", 0, { tool, severity: "P2", alertService: "x" });
      await w.monitoringSync(tool);
      expect(w.records()).toEqual([a]);
    });
  },
);

describe.each(["grafana", "datadog", "cloudwatch"] as const)(
  "%s's alerts share records with the other tools'",
  (tool) => {
    test("it joins the record of a page", async () => {
      const w = world();
      w.connect("pagerduty");
      const p = w.page("P", -5);
      await w.pagesSync();
      const a = w.alert("a", 0, { tool });
      await w.monitoringSync(tool);
      expect(w.records()).toEqual([p]);
      expect(w.decision(a)).toMatchObject({ state: "joined", recordItemId: p });
    });

    test("one that was left out at the first read opens none", async () => {
      const w = world();
      const a = w.alert("a", 0, { tool, baseline: true });
      await w.monitoringSync(tool);
      expect(w.records()).toEqual([]);
      expect(w.decision(a)?.state).toBe("skipped");
    });

    test.each([
      [true, "the other tool"],
      [false, "it"],
    ])("the same outage in both (%p: %s read first): one record", async (otherFirst) => {
      const [first, second] = otherFirst
        ? (["prometheus", tool] as const)
        : ([tool, "prometheus"] as const);
      const w = world();
      const a = w.alert("a", 0, { tool: first });
      await w.monitoringSync(first);
      w.at(3);
      const b = w.alert("b", 2, { tool: second });
      await w.monitoringSync(second);
      expect(w.records()).toEqual([a]);
      expect(w.decision(b)).toMatchObject({ state: "joined", recordItemId: a });
      expect(getByTriggerItem(w.db, a)?.markdown).toContain(`- ${second}, critical`);
    });

    test("both indexed before the first step: the earlier one opens the record", async () => {
      const w = world();
      const late = w.alert("a", 2, { tool: "prometheus" });
      const early = w.alert("b", 1, { tool });
      w.at(3);
      await w.monitoringSync("prometheus");
      expect(w.records()).toEqual([early]);
      expect(w.decision(late)?.recordItemId).toBe(early);
    });

    test("removing it erases the page's record that names its alert", async () => {
      const w = world();
      const p = w.page("P", 0);
      w.alert("a", 1, { tool });
      w.at(2);
      await w.pagesSync();
      expect(getByTriggerItem(w.db, p)?.markdown).toContain(tool);
      w.db.run("DELETE FROM item WHERE service = ?", [tool]);
      eraseIncidentDataForService(w.db, tool);
      expect(w.records()).toEqual([]);
    });
  },
);

describe("CloudWatch's alarms, which have no severity and no environment", () => {
  const tool = "cloudwatch";

  test("a linked one opens a record that says how it was linked; one nobody linked does not", async () => {
    const w = world();
    const a = w.alert("a", 0, { tool });
    const b = w.alert("b", 0, { tool, name: "billing-over-budget" });
    await w.monitoringSync(tool);
    expect(w.records()).toEqual([a]);
    expect(getByTriggerItem(w.db, a)?.markdown).toContain("cloudwatch_alarm");
    expect(w.decision(b)).toBeNull();
    await w.engine.assembleNow(b, { own: true });
    expect(w.records()).toEqual([a, b].sort());
  });

  test("one that is linked days later gets its record then", async () => {
    const w = alertWorld({ cloudwatchAlarms: [] });
    worlds.push(w);
    const a = w.alert("a", 0, { tool });
    await w.monitoringSync(tool);
    expect(w.records()).toEqual([]);
    w.at(3 * 24 * 60);
    w.link({ cloudwatchAlarms: ["payments-*"] });
    await w.monitoringSync(tool);
    expect(w.records()).toEqual([a]);
  });

  test("a muted one opens none", async () => {
    const w = world();
    w.alert("a", 0, { tool, muted: "yes" });
    await w.monitoringSync(tool);
    expect(w.records()).toEqual([]);
  });

  test("`severities` without critical switches them off", async () => {
    const w = world();
    w.incident = { ...w.incident, severities: ["p1"] };
    w.alert("a", 0, { tool });
    await w.monitoringSync(tool);
    expect(w.records()).toEqual([]);
  });
});
