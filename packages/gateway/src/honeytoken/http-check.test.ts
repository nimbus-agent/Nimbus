import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { newDecoy } from "./decoy.ts";
import { checkHttpRequest, HTTP_CHECK_MAX_BODY_BYTES, redactHttpResponse } from "./http-check.ts";
import {
  type PlantedForTest,
  plantForTest,
  unplantForTest,
} from "./testing/planted.test-helpers.ts";

const URL_BASE = "http://127.0.0.1:1";
const isText = (t: string | null): boolean => t?.startsWith("application/json") ?? false;

let decoy: PlantedForTest;
beforeEach(() => {
  decoy = plantForTest();
});
afterEach(() => unplantForTest());

const post = (path: string, body: string, headers: Record<string, string> = {}): Request =>
  new Request(`${URL_BASE}${path}`, { method: "POST", body, headers });

describe("a request", () => {
  test("with a decoy in the path, a parameter, a header or the body: 400, and a detail that quotes nothing", async () => {
    const d = decoy.github;
    const requests = [
      new Request(`${URL_BASE}/v1/items/${d}`),
      new Request(`${URL_BASE}/v1/search?q=${d}`),
      new Request(`${URL_BASE}/v1/items`, { headers: { authorization: `Bearer ${d}` } }),
      post("/v1/clips", JSON.stringify({ text: d })),
    ];
    for (const req of requests) {
      const out = await checkHttpRequest(req);
      if (!(out instanceof Response)) throw new Error("not refused");
      expect([out.status, await out.json()]).toEqual([400, { error: "bad_request" }]);
    }
    expect(decoy.sightings().map((s) => s.detail)).toEqual([
      "GET /v1/items/*",
      "GET /v1/search",
      "GET /v1/items",
      "POST /v1/clips",
    ]);
  });

  test("without one: the body, method and headers arrive unchanged", async () => {
    const body = JSON.stringify({ text: newDecoy("github")[0]?.value });
    const out = await checkHttpRequest(post("/v1/clips?a=1", body, { "x-a": "b" }));
    if (out instanceof Response) throw new Error("refused");
    expect([out.method, out.url, out.headers.get("x-a"), await out.text()]).toEqual([
      "POST",
      `${URL_BASE}/v1/clips?a=1`,
      "b",
      body,
    ]);
    expect(decoy.sightings()).toEqual([]);
  });

  test("too large to read: 413; with nothing planted it is not read at all", async () => {
    const big = "x".repeat(HTTP_CHECK_MAX_BODY_BYTES + 1);
    expect(await checkHttpRequest(post("/v1/clips", big))).toMatchObject({ status: 413 });
    unplantForTest();
    const req = post("/v1/clips", big);
    expect(await checkHttpRequest(req)).toBe(req);
    expect(req.bodyUsed).toBe(false);
  });
});

test("an answer: a text body is redacted, another type and an empty one are passed on", async () => {
  const json = Response.json({ a: decoy.github }, { status: 201, headers: { "x-a": "b" } });
  const out = await redactHttpResponse(json, isText);
  expect([out.status, out.headers.get("x-a"), await out.json()]).toEqual([
    201,
    "b",
    { a: "<honeytoken>" },
  ]);
  const image = new Response(decoy.github, { headers: { "content-type": "image/png" } });
  expect(await redactHttpResponse(image, isText)).toBe(image);
  const empty = new Response(null, { status: 204 });
  expect(await redactHttpResponse(empty, isText)).toBe(empty);
});
