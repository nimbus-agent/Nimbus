// When this computer slept, or its clock was wrong, an alert still waits for the page, and not for ever.
import { afterEach, describe, expect, test } from "bun:test";

import type { ServiceConfig } from "../metrics/dora-config.ts";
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
