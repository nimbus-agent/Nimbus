import { describe, expect, test } from "bun:test";
import { RateLimitError, UnauthenticatedError } from "../sync/types.ts";
import { alertKeyHash } from "./monitoring/alert-episodes.ts";
import { monitoringGet } from "./monitoring/monitoring-request.ts";
import { firingQuery, parseRange, parseServerTime, parseSummaries } from "./prometheus-api.ts";

const matrix = (result: unknown): string =>
  JSON.stringify({ status: "success", data: { resultType: "matrix", result } });
const ERROR_ANSWER = JSON.stringify({
  status: "error",
  errorType: "bad_data",
  error: "secret text",
});
const NO_ANSWERS = [ERROR_ANSWER, "<html>Sign in</html>", "[]", "null", '{"status":"success"}'];

test("the query counts firing instances and looks back over the whole minute", () => {
  expect(firingQuery("service")).toBe(
    'count by (alertname, severity, environment, env, service) (max_over_time(ALERTS{alertstate="firing",severity!="none"}[1m]))',
  );
  expect(firingQuery("team")).toContain("env, team)");
});

describe("parseServerTime", () => {
  test("reads the answer to time()", () => {
    const text = JSON.stringify({
      status: "success",
      data: { resultType: "scalar", result: [1798567786.5, "1798567786.5"] },
    });
    expect(parseServerTime(text)).toBe(1_798_567_786_500);
  });

  test.each([
    ...NO_ANSWERS,
    JSON.stringify({ status: "success", data: { resultType: "scalar", result: [1, "NaN"] } }),
    JSON.stringify({ status: "success", data: { resultType: "scalar", result: [1, "-5"] } }),
    JSON.stringify({ status: "success", data: { resultType: "vector", result: [1, "5"] } }),
  ])("%s is no time", (text) => {
    expect(parseServerTime(text)).toBeNull();
  });
});

describe("parseRange", () => {
  test("forty instances are one series with their number", () => {
    const text = matrix([
      {
        metric: {
          alertname: "HighErrorRate",
          environment: "production",
          service: "checkout",
          severity: "critical",
        },
        values: [
          [1798567740, "40"],
          [1798567800, "39"],
        ],
      },
    ]);
    expect(parseRange(text, "service")).toEqual([
      {
        key: {
          name: "HighErrorRate",
          environment: "production",
          service: "checkout",
          severity: "critical",
        },
        points: [
          [1_798_567_740_000, 40],
          [1_798_567_800_000, 39],
        ],
      },
    ]);
  });

  test("`env` names the environment when `environment` does not, and the owner's label the service", () => {
    const metric = { alertname: "A", env: "staging", service: "x", team: "pay" };
    const text = matrix([
      { metric, values: [[60, "1"]] },
      { metric: { ...metric, environment: "production" }, values: [[60, "1"]] },
    ]);
    expect(parseRange(text, "team")?.map((s) => [s.key.environment, s.key.service])).toEqual([
      ["staging", "pay"],
      ["production", "pay"],
    ]);
  });

  test("labels are cleaned, whatever they hold", () => {
    const text = matrix([
      { metric: { alertname: "a\nb\u0007", service: "x".repeat(10_000) }, values: [[60, "1"]] },
      { metric: { alertname: "" }, values: [[60, "1"]] },
      { metric: JSON.parse('{"alertname":"C","__proto__":"x"}'), values: [[60, "1"]] },
    ]);
    const keys = parseRange(text, "__proto__")?.map((s) => s.key);
    expect(keys?.map((k) => k.name)).toEqual(["a b", "C"]);
    expect(parseRange(text, "service")?.[0]?.key.service).toHaveLength(200);
  });

  test("no firing alert is an empty list, not a failure", () => {
    expect(parseRange(matrix([]), "service")).toEqual([]);
  });

  test.each([
    ...NO_ANSWERS,
    matrix({}),
    matrix([5]),
    matrix([{ metric: { alertname: "A" } }]),
    matrix([{ metric: { alertname: "A" }, values: [["60", "1"]] }]),
    matrix([{ metric: { alertname: "A" }, values: [[60, 1]] }]),
    matrix([{ metric: { alertname: "A" }, values: [[60, "many"]] }]),
    matrix([{ metric: { alertname: "A" }, values: [60] }]),
    JSON.stringify({ status: "success", data: { resultType: "vector", result: [] } }),
  ])("%s is not a range", (text) => {
    expect(parseRange(text, "service")).toBeNull();
  });
});

describe("parseSummaries", () => {
  const labels = { alertname: "A", service: "s", severity: "critical", environment: "" };
  const hash = alertKeyHash({ name: "A", service: "s", severity: "critical", environment: "" });
  const alert = (summary: unknown, state = "firing", instance = "1"): unknown => ({
    labels: { ...labels, instance },
    annotations: summary === undefined ? {} : { summary },
    state,
  });
  const answer = (alerts: unknown): string =>
    JSON.stringify({ status: "success", data: { alerts } });
  const read = (...alerts: unknown[]): string | undefined =>
    parseSummaries(answer(alerts), "service").get(hash);

  test("the text all firing instances share", () => {
    expect(read(alert("Too many\nerrors"), alert("Too many\nerrors"))).toBe("Too many errors");
    expect(read(alert("x".repeat(500)))).toHaveLength(200);
  });

  test("a text that differs between instances usually names a server and is left out", () => {
    expect(read(alert("Errors on node-1"), alert("Errors on node-2"))).toBeUndefined();
    expect(read(alert("Errors"), alert(undefined))).toBeUndefined();
    const long = "x".repeat(300);
    expect(read(alert(`${long}1`), alert(`${long}2`))).toBeUndefined();
  });

  test("an alert that is only pending says nothing", () => {
    expect(read(alert("Errors", "pending"))).toBeUndefined();
    expect(read(alert("Errors"), alert("Other", "pending"))).toBe("Errors");
  });

  test.each([...NO_ANSWERS, answer({}), answer([5, { labels: 5 }, {}])])(
    "%s has no summaries",
    (text) => {
      expect(parseSummaries(text, "service").size).toBe(0);
    },
  );
});

describe("monitoringGet", () => {
  const NONE = { token: null, username: null, password: null };
  type Call = { url: string; auth: string | null };
  function get(
    reply: (url: string) => Response | Promise<Response>,
    auth: Parameters<typeof monitoringGet>[0]["auth"] = NONE,
  ): { calls: Call[]; text: Promise<string> } {
    const calls: Call[] = [];
    const text = monitoringGet({
      root: "https://p.example/base",
      path: "/api/v1/query",
      params: new URLSearchParams({ query: "time()" }),
      auth,
      what: "prometheus: time",
      fetchImpl: async (url, init) => {
        calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
        return reply(url);
      },
    });
    return { calls, text };
  }

  test("asks under the stored address and sends the secret that is there", async () => {
    const ok = (): Response => new Response("yes");
    const plain = get(ok);
    expect(await plain.text).toBe("yes");
    expect(plain.calls).toEqual([
      { url: "https://p.example/base/api/v1/query?query=time%28%29", auth: null },
    ]);
    const token = get(ok, { ...NONE, token: "tok" });
    await token.text;
    expect(token.calls[0]?.auth).toBe("Bearer tok");
    const basic = get(ok, { ...NONE, username: "me", password: "p:ä" });
    await basic.text;
    expect(basic.calls[0]?.auth).toBe(`Basic ${Buffer.from("me:p:ä").toString("base64")}`);
  });

  test("each failure has a fixed text without address or answer", async () => {
    const secretBody = "internal detail https://p.example";
    const failing = async (
      reply: () => Response | Promise<Response>,
    ): Promise<{ name: string; message: string }> => {
      try {
        await get(reply).text;
      } catch (err) {
        if (err instanceof Error) return { name: err.constructor.name, message: err.message };
      }
      throw new Error("did not fail");
    };
    expect(await failing(() => new Response(secretBody, { status: 500 }))).toEqual({
      name: "SyncRequestFailedError",
      message: "prometheus: time: HTTP 500",
    });
    expect((await failing(() => Promise.reject(new Error(secretBody)))).message).toBe(
      "prometheus: time: the service could not be reached",
    );
    const elsewhere = { status: 302, headers: { location: "https://other.example/" } };
    expect((await failing(() => new Response(null, elsewhere))).message).toContain("redirect");
    const huge = { headers: { "content-length": String(17 * 1024 * 1024) } };
    expect((await failing(() => new Response(secretBody, huge))).message).toBe(
      "prometheus: time: the answer was too large",
    );
    expect((await failing(() => new Response("", { status: 401 }))).name).toBe(
      UnauthenticatedError.name,
    );
    expect((await failing(() => new Response("", { status: 403 }))).name).toBe(
      UnauthenticatedError.name,
    );
  });

  test("a redirect to another address gets no request", async () => {
    const { calls, text } = get(
      () => new Response(null, { status: 302, headers: { location: "https://other.example/x" } }),
      { ...NONE, token: "tok" },
    );
    await expect(text).rejects.toThrow("redirect");
    expect(calls).toHaveLength(1);
  });

  test("too many requests waits as long as the server says", async () => {
    const { text } = get(
      () => new Response("", { status: 429, headers: { "retry-after": "120" } }),
    );
    const err = await text.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    const wait = (err as RateLimitError).retryAfter.getTime() - Date.now();
    expect(wait).toBeGreaterThan(110_000);
    expect(wait).toBeLessThanOrEqual(120_000);
  });
});
