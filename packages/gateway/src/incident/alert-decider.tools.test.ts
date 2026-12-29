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

describe("Grafana's alerts are decided on like Prometheus'", () => {
  test("a severe one opens its own record, a warning and a muted one do not", async () => {
    const w = world();
    const a = w.alert("a", 0, { tool: "grafana" });
    w.alert("b", 0, { tool: "grafana", severity: "warning", alertService: "x" });
    w.alert("c", 0, { tool: "grafana", muted: "yes", alertService: "y" });
    await w.monitoringSync("grafana");
    expect(w.records()).toEqual([a]);
  });

  test.each(["prometheus", "grafana"] as const)(
    "%s: P1 opens one too, P2 does not",
    async (tool) => {
      const w = world();
      const a = w.alert("a", 0, { tool, severity: "P1" });
      w.alert("b", 0, { tool, severity: "P2", alertService: "x" });
      await w.monitoringSync(tool);
      expect(w.records()).toEqual([a]);
    },
  );

  test("it joins the record of a page", async () => {
    const w = world();
    w.connect("pagerduty");
    const p = w.page("P", -5);
    await w.pagesSync();
    const a = w.alert("a", 0, { tool: "grafana" });
    await w.monitoringSync("grafana");
    expect(w.records()).toEqual([p]);
    expect(w.decision(a)).toMatchObject({ state: "joined", recordItemId: p });
  });

  test("one that was left out at the first read opens none", async () => {
    const w = world();
    const a = w.alert("a", 0, { tool: "grafana", baseline: true });
    await w.monitoringSync("grafana");
    expect(w.records()).toEqual([]);
    expect(w.decision(a)?.state).toBe("skipped");
  });

  test.each([
    ["prometheus", "grafana"],
    ["grafana", "prometheus"],
  ] as const)("the same outage in both, %s read first: one record", async (first, second) => {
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
    const early = w.alert("b", 1, { tool: "grafana" });
    w.at(3);
    await w.monitoringSync("prometheus");
    expect(w.records()).toEqual([early]);
    expect(w.decision(late)?.recordItemId).toBe(early);
  });

  test("removing Grafana erases the page's record that names its alert", async () => {
    const w = world();
    const p = w.page("P", 0);
    w.alert("a", 1, { tool: "grafana" });
    w.at(2);
    await w.pagesSync();
    expect(getByTriggerItem(w.db, p)?.markdown).toContain("grafana");
    w.db.run("DELETE FROM item WHERE service = 'grafana'");
    eraseIncidentDataForService(w.db, "grafana");
    expect(w.records()).toEqual([]);
  });
});
