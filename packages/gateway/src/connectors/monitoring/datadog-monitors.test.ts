import { describe, expect, test } from "bun:test";
import type { MuteState } from "./alert-episodes.ts";
import { alertingMonitorIds, firingMonitors, parseMonitorPage } from "./datadog-monitors.ts";

const NOW = Date.UTC(2026, 11, 29, 12);
const at = (minutesAgo: number): number => NOW / 1000 - minutesAgo * 60;
const group = (status: string, last_triggered_ts?: unknown) => ({
  name: "g",
  status,
  last_triggered_ts,
});
const monitor = (over: Record<string, unknown> = {}) => ({
  id: 7,
  name: "Checkout errors",
  type: "query alert",
  query: "avg(last_5m):sum:errors{*} by {service} > 5",
  overall_state: "Alert",
  multi: true,
  tags: ["team:shop", "important"],
  priority: null,
  state: { groups: { "service:checkout,env:prod": group("Alert", at(10)) } },
  ...over,
});
function read(list: readonly unknown[]) {
  const page = parseMonitorPage(JSON.stringify(list));
  if (page === null) throw new Error("not read");
  return page.monitors;
}
const firing = (
  list: readonly unknown[],
  muteOf: (id: string, group: string, grouped: boolean) => MuteState = () => "no",
) => firingMonitors(read(list), "service", NOW, muteOf);
const keys = (list: readonly unknown[]) => firing(list).map((a) => a.series.key);
const groups = (g: Record<string, unknown>) => ({ state: { groups: g } });

describe("a page of monitors", () => {
  test("anything but a list is not one", () => {
    for (const text of ["<html>", "{}", "null", '{"errors":["Forbidden"]}']) {
      expect(parseMonitorPage(text)).toBeNull();
    }
    expect(parseMonitorPage("[]")).toEqual({ monitors: [], rawCount: 0 });
  });

  test("an entry without an id is skipped but counted", () => {
    const page = parseMonitorPage(JSON.stringify([1, null, "x", { name: "n" }, monitor()]));
    expect(page?.rawCount).toBe(5);
    expect(page?.monitors.map((m) => m.id)).toEqual(["7"]);
  });

  test("a monitor without a name is called by its id", () => {
    expect(read([{ id: "a" }, { id: "b", name: "" }]).map((m) => m.name)).toEqual([
      "monitor a",
      "monitor b",
    ]);
  });
});

describe("what alerts", () => {
  test("one alert with the service and environment of its group and its beginning", () => {
    expect(firing([monitor()])).toMatchObject([
      {
        sinceMs: NOW - 600_000,
        sinceKnown: true,
        muted: "no",
        summary: undefined,
        series: {
          key: { name: "Checkout errors", service: "checkout", environment: "prod", severity: "" },
          points: [
            [NOW - 600_000, 1],
            [NOW, 1],
          ],
          unbroken: true,
        },
      },
    ]);
  });

  test("each service its own alert, the groups of one service together", () => {
    const list = [
      monitor(
        groups({
          "service:checkout,host:a": group("Alert", at(5)),
          "service:checkout,host:b": group("Alert", at(20)),
          "service:cart,host:a": group("Alert", at(1)),
        }),
      ),
    ];
    const seen = firing(list).map((a) => [
      a.series.key.service,
      a.sinceMs,
      a.series.points[0]?.[1],
    ]);
    expect(seen).toEqual([
      ["checkout", NOW - 20 * 60_000, 2],
      ["cart", NOW - 60_000, 1],
    ]);
  });

  test("not a draft, which tells nobody; it is still a monitor", () => {
    const draft = monitor({ draft_status: "draft" });
    expect(firing([draft])).toEqual([]);
    expect(parseMonitorPage(JSON.stringify([draft]))?.monitors).toHaveLength(1);
    expect(firing([monitor({ draft_status: "published" })])).toHaveLength(1);
  });

  test("not a warning, no data, or a group that is fine again", () => {
    const states = ["OK", "Warn", "No Data", "Skipped", "Ignored", "Unknown"];
    const all = Object.fromEntries(states.map((s, i) => [`host:${String(i)}`, group(s, at(1))]));
    expect(firing([monitor({ ...groups(all), overall_state: "Warn" })])).toEqual([]);
  });

  test("a monitor that alerts without naming a group is one alert since now", () => {
    for (const state of [undefined, {}, { groups: {} }, { groups: null }]) {
      const [alert, ...rest] = firing([monitor({ state, multi: false, tags: ["service:cart"] })]);
      expect(rest).toEqual([]);
      expect(alert).toMatchObject({ sinceMs: NOW, sinceKnown: false });
      expect(alert?.series.points).toEqual([[NOW, 1]]);
      expect(alert?.series.unbroken).toBeUndefined();
      expect(alert?.series.key.service).toBe("cart");
    }
  });

  test.each([[undefined], [null], [0], [-5], ["yesterday"]])(
    "a beginning of %p is unknown",
    (ts) => {
      const [alert] = firing([monitor(groups({ "*": group("Alert", ts) }))]);
      expect(alert).toMatchObject({ sinceMs: NOW, sinceKnown: false });
    },
  );

  test("a beginning in the future is now", () => {
    const [alert] = firing([monitor(groups({ "*": group("Alert", at(-5)) }))]);
    expect(alert).toMatchObject({ sinceMs: NOW, sinceKnown: true });
  });
});

describe("tags", () => {
  test("the group's before the monitor's", () => {
    const tags = ["service:web", "env:dev", "severity:warning"];
    expect(keys([monitor({ tags })])[0]).toEqual({
      name: "Checkout errors",
      service: "checkout",
      environment: "prod",
      severity: "warning",
    });
    expect(keys([monitor({ tags, ...groups({ "*": group("Alert") }) })])[0]).toMatchObject({
      service: "web",
      environment: "dev",
    });
  });

  test("`environment` before `env`, but the group before the monitor", () => {
    const g = groups({ "env:prod": group("Alert") });
    expect(keys([monitor({ ...g, tags: ["environment:dev"] })])[0]?.environment).toBe("prod");
    const both = groups({ "env:a,environment:b": group("Alert") });
    expect(keys([monitor(both)])[0]?.environment).toBe("b");
  });

  test("several values on the monitor say nothing about the group", () => {
    const g = groups({ "*": group("Alert") });
    const tags = ["service:a", "service:b", "environment:x", "environment:y", "env:prod"];
    expect(keys([monitor({ ...g, tags })])[0]).toMatchObject({ service: "", environment: "prod" });
    expect(keys([monitor({ ...g, tags: ["service:a", "service:a"] })])[0]?.service).toBe("a");
  });

  test("split at the first colon; what is no tag is left alone", () => {
    const g = groups({ "url:https://x:1,service:a:b,plain": group("Alert") });
    expect(keys([monitor({ ...g, tags: [5, null, ":x", "service:"] })])[0]?.service).toBe("a:b");
    expect(keys([monitor({ ...g, tags: "service:z" })])[0]?.service).toBe("a:b");
  });

  test("an empty value is no value", () => {
    const g = groups({ "service:,env: ": group("Alert") });
    const tags = ["service:", "service:web", "env:prod"];
    expect(keys([monitor({ ...g, tags })])[0]).toMatchObject({
      service: "web",
      environment: "prod",
    });
  });

  test("the owner's own name for the service tag", () => {
    const list = read([monitor(groups({ "app:shop,service:x": group("Alert") }))]);
    expect(firingMonitors(list, "app", NOW, () => "no")[0]?.series.key.service).toBe("shop");
  });

  test("the severity tag, else the priority", () => {
    const severity = (over: Record<string, unknown>) => keys([monitor(over)])[0]?.severity;
    expect([1, 2, 5].map((priority) => severity({ priority }))).toEqual(["P1", "P2", "P5"]);
    expect([null, 0, 6, 1.5, "1"].map((priority) => severity({ priority }))).toEqual(
      Array.from({ length: 5 }, () => ""),
    );
    expect(severity({ priority: 4, tags: ["severity:critical"] })).toBe("critical");
    expect(firing([monitor({ priority: 1, tags: ["severity:None"] })])).toEqual([]);
  });
});

describe("two monitors with the same name and tags are one alert", () => {
  const two = [
    monitor({ id: 1, ...groups({ "*": group("Alert") }) }),
    monitor({ id: 2, ...groups({ "*": group("Alert", at(30)) }) }),
  ];

  test("the known beginning counts", () => {
    expect(firing(two)).toMatchObject([
      { sinceMs: NOW - 30 * 60_000, sinceKnown: true, series: { unbroken: true } },
    ]);
  });

  test("muted only when all of it is, unknown when nothing is known to be heard", () => {
    const muted = (one: MuteState, other: MuteState) =>
      firing(two, (id) => (id === "1" ? one : other))[0]?.muted;
    expect(muted("yes", "yes")).toBe("yes");
    expect([muted("yes", "no"), muted("no", "yes"), muted("unknown", "no")]).toEqual([
      "no",
      "no",
      "no",
    ]);
    expect([muted("yes", "unknown"), muted("unknown", "unknown")]).toEqual(["unknown", "unknown"]);
  });
});

test("whether a group is muted is asked with the monitor, the group and whether it has groups", () => {
  const asked: unknown[] = [];
  const list = [monitor(), monitor({ id: 8, multi: false, state: {} })];
  firing(list, (...args) => {
    asked.push(args);
    return "no";
  });
  expect(asked).toEqual([
    ["7", "service:checkout,env:prod", true],
    ["8", "*", false],
  ]);
});

test("asked about first: the severe, then the latest, unknown beginnings last, never a silent one", () => {
  const one = (id: unknown, minutesAgo: number | null, over: Record<string, unknown> = {}) =>
    monitor({
      id,
      ...groups({ "*": group("Alert", minutesAgo === null ? undefined : at(minutesAgo)) }),
      ...over,
    });
  const list = [
    one("unknown", null),
    one("a-old", 90),
    one("b", 5),
    one("a", 5),
    one("old-severe", 900, { priority: 1 }),
    one("severe", 9, { tags: ["severity:page"] }),
    one("silent", 1, { tags: ["severity:none"] }),
    monitor({ id: "fine", overall_state: "OK", state: { groups: {} } }),
  ];
  expect(alertingMonitorIds(read(list))).toEqual([
    "severe",
    "old-severe",
    "a",
    "b",
    "a-old",
    "unknown",
  ]);
});

test("5,000 groups take no time", () => {
  const many = Object.fromEntries(
    Array.from({ length: 5_000 }, (_, i) => [
      `service:checkout,host:${String(i)}`,
      group("Alert", at(i)),
    ]),
  );
  const list = read([monitor(groups(many))]);
  const startedAt = performance.now();
  const alerts = firingMonitors(list, "service", NOW, () => "no");
  expect(alerts.map((a) => a.series.points[0])).toEqual([[NOW - 4_999 * 60_000, 5_000]]);
  expect(performance.now() - startedAt).toBeLessThan(1_000);
});
