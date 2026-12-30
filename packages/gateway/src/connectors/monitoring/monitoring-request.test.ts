import { describe, expect, test } from "bun:test";
import { RateLimitError, UnauthenticatedError } from "../../sync/types.ts";
import { type MonitoringFetch, monitoringAnswer, monitoringGet } from "./monitoring-request.ts";

const TOKEN = "tok-secret";
const ask = (fetchImpl: MonitoringFetch) => ({
  root: "https://mon.example/base",
  path: "/api/alerts",
  params: new URLSearchParams(),
  auth: { token: TOKEN, username: null, password: null },
  what: "mon: alerts",
  fetchImpl,
});
const answering =
  (body: string, init?: ResponseInit): MonitoringFetch =>
  async () =>
    new Response(body, init);
const huge = "x".repeat(16 * 1024 * 1024 + 1);

describe("monitoringAnswer", () => {
  test("a tool with headers of its own gets them, and nobody it redirects to does", async () => {
    const sent: [string, string | null, string | null][] = [];
    const fetchImpl: MonitoringFetch = async (url, init) => {
      const h = new Headers(init?.headers);
      sent.push([new URL(url).origin, h.get("dd-api-key"), h.get("authorization")]);
      return new Response("", { status: 302, headers: { location: "https://other.example/" } });
    };
    const request = { ...ask(fetchImpl), auth: { headers: { "DD-API-KEY": TOKEN } } };
    await expect(monitoringAnswer(request)).rejects.toThrow("redirect");
    expect(sent).toEqual([["https://mon.example", TOKEN, null]]);
  });

  test("gives the text and the server's clock", async () => {
    const date = "Tue, 29 Dec 2026 20:50:48 GMT";
    expect(await monitoringAnswer(ask(answering("[]", { headers: { date } })))).toEqual({
      status: 200,
      text: "[]",
      serverNowMs: Date.UTC(2026, 11, 29, 20, 50, 48),
    });
  });

  test.each([undefined, "yesterday", "Thu, 01 Jan 1970 00:00:00 GMT"])(
    "a clock of %p is no clock",
    async (date) => {
      const init = date === undefined ? {} : { headers: { date } };
      expect((await monitoringAnswer(ask(answering("[]", init)))).serverNowMs).toBeNull();
    },
  );

  test.each([401, 403, 404, 500])("HTTP %p is an answer", async (status) => {
    const answer = await monitoringAnswer(ask(answering("no", { status })));
    expect(answer.status).toBe(status);
  });

  test("asked too often waits as long as the server says", async () => {
    const init = { status: 429, headers: { "retry-after": "7" } };
    await expect(monitoringAnswer(ask(answering("", init)))).rejects.toBeInstanceOf(RateLimitError);
  });

  test("an answer that is too large fails, but a refusal stays a refusal", async () => {
    await expect(monitoringAnswer(ask(answering(huge)))).rejects.toThrow(
      "mon: alerts: the answer was too large",
    );
    expect(await monitoringAnswer(ask(answering(huge, { status: 403 })))).toMatchObject({
      status: 403,
      text: "",
    });
  });

  test("the token does not follow a redirect to another address", async () => {
    const asked: string[] = [];
    const redirecting: MonitoringFetch = async (url) => {
      asked.push(url);
      return new Response("", { status: 302, headers: { location: "https://other.example/" } });
    };
    await expect(monitoringAnswer(ask(redirecting))).rejects.toThrow("redirect");
    expect(asked).toEqual(["https://mon.example/base/api/alerts"]);
  });
});

describe("monitoringGet", () => {
  test.each([401, 403])("HTTP %p is signed out, also when the answer is huge", async (status) => {
    await expect(monitoringGet(ask(answering(huge, { status })))).rejects.toBeInstanceOf(
      UnauthenticatedError,
    );
  });

  test("any other failure names what was asked and not the token", async () => {
    await expect(monitoringGet(ask(answering(TOKEN, { status: 500 })))).rejects.toThrow(
      /^mon: alerts: HTTP 500$/,
    );
  });
});
