import { describe, expect, test } from "bun:test";
import { alertKeyHash } from "./alert-episodes.ts";
import { parseFiringAlerts } from "./firing-alerts.ts";

const NOW = Date.UTC(2026, 11, 29, 20, 50, 48);
const START = Date.UTC(2026, 11, 29, 20, 50, 20);
const LABELS = {
  __alert_rule_uid__: "down",
  alertname: "Checkout is down",
  environment: "prod",
  grafana_folder: "Shop",
  service: "checkout",
  severity: "critical",
};

type Raw = Record<string, unknown>;
/** One entry as Grafana 13.4.1 writes it. */
const entry = (labels: Raw = {}, over: Raw = {}): Raw => ({
  annotations: { __orgId__: "1", summary: "Checkout answers nothing" },
  endsAt: "2026-12-29T22:52:20.000+02:00",
  fingerprint: "3306408f563f3425",
  receivers: [{ name: "empty" }],
  startsAt: "2026-12-29T22:50:20.000+02:00",
  status: { inhibitedBy: [], silencedBy: [], state: "active" },
  updatedAt: "2026-12-29T22:50:28.005+02:00",
  generatorURL: "http://localhost:13000/alerting/grafana/down/view",
  labels: { ...LABELS, ...labels },
  ...over,
});
const parse = (list: unknown, serviceLabel = "service") =>
  parseFiringAlerts(JSON.stringify(list), serviceLabel, NOW);

describe("parseFiringAlerts", () => {
  test("one alert, with its exact beginning", () => {
    const key = {
      name: "Checkout is down",
      service: "checkout",
      environment: "prod",
      severity: "critical",
    };
    expect(parse([entry()])).toEqual([
      {
        keyHash: alertKeyHash(key),
        sinceMs: START,
        sinceKnown: true,
        series: {
          key,
          points: [
            [START, 1],
            [NOW, 1],
          ],
          unbroken: true,
        },
        summary: "Checkout answers nothing",
        muted: "no",
      },
    ]);
  });

  test("forty instances are one alert that began with the first of them", () => {
    const earliest = "2026-12-08T06:00:00Z";
    const list = Array.from({ length: 40 }, (_, i) =>
      entry({ pod: `p${String(i)}` }, i === 7 ? { startsAt: earliest } : {}),
    );
    const [only, ...more] = parse(list) ?? [];
    expect(more).toEqual([]);
    expect(only?.series.points).toEqual([
      [Date.parse(earliest), 40],
      [NOW, 40],
    ]);
  });

  test.each(["2026-12-29T20:50:48Z", "2026-12-29T21:30:00Z"])(
    "one that begins at %s, now or later, begins now and is counted once",
    (startsAt) => {
      expect(parse([entry({}, { startsAt })])?.[0]?.series.points).toEqual([[NOW, 1]]);
    },
  );

  test("each severity and environment is its own alert", () => {
    const list = [entry(), entry({ severity: "warning" }), entry({ environment: "staging" })];
    expect(parse(list)).toHaveLength(3);
  });

  test("the service is read from the label the owner named", () => {
    expect(parse([entry({ team: "shop" })], "team")?.[0]?.series.key.service).toBe("shop");
  });

  test("two rules whose data source does not answer are one alert of the service", () => {
    const failing = (rulename: string): Raw => entry({ alertname: "DatasourceError", rulename });
    expect(parse([failing("Checkout is slow"), failing("Checkout is down")])).toHaveLength(1);
  });

  const suppressed = { status: { inhibitedBy: [], silencedBy: ["x"], state: "suppressed" } };

  test("muted only when every instance is", () => {
    const muted = entry({ pod: "a" }, suppressed);
    expect(parse([muted, entry({ pod: "b" })])?.[0]?.muted).toBe("no");
    expect(parse([muted, entry({ pod: "b" }, suppressed)])?.[0]?.muted).toBe("yes");
  });

  test("a summary only when all instances have the same", () => {
    const other = entry({ pod: "b" }, { annotations: { summary: "node-2 answers nothing" } });
    expect(parse([entry({ pod: "a" }), other])?.[0]?.summary).toBeUndefined();
    expect(parse([entry({}, { annotations: undefined })])?.[0]?.summary).toBeUndefined();
  });

  test("severity none, no name, and what Grafana has not looked at yet are left out", () => {
    const list = [
      entry({ severity: "none" }),
      entry({ severity: " None" }),
      entry({ alertname: "" }),
      entry({}, { status: { state: "unprocessed" } }),
    ];
    expect(parse(list)).toEqual([]);
  });

  test("nothing fires", () => {
    expect(parse([])).toEqual([]);
  });

  test.each([
    ["an object", { message: "no" }],
    ["an entry that is no object", [null]],
    ["no labels", [entry({}, { labels: undefined })]],
    ["no status", [entry({}, { status: undefined })]],
    ["a status without a word", [entry({}, { status: {} })]],
    ["no beginning", [entry({}, { startsAt: undefined })]],
    ["an unreadable beginning", [entry({}, { startsAt: "soon" })]],
    ["Go's empty time", [entry({}, { startsAt: "0001-01-01T00:00:00Z" })]],
  ])("%s is no list of alerts, not even in part", (_what, list) => {
    expect(parse(list)).toBeNull();
    if (Array.isArray(list)) expect(parse([entry(), ...(list as unknown[])])).toBeNull();
  });

  test("a sign-in page is no list of alerts", () => {
    expect(parseFiringAlerts("<html>Sign in</html>", "service", NOW)).toBeNull();
  });
});
