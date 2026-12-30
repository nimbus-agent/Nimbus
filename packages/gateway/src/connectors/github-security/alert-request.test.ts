import { describe, expect, test } from "bun:test";
import { RateLimitError, UnauthenticatedError } from "../../sync/types.ts";
import { GITHUB_DOTCOM_BASE, resolveGithubBase, type ValidGithubBase } from "../github-api-base.ts";
import type { AlertList } from "./alert-mapping.ts";
import { alertClient, type PageNext } from "./alert-request.ts";
import { limiterContext } from "./testing/fake-context.ts";

const REPO = "Acme/API";
const API = "https://api.github.com/repos/Acme/API";
const PAT = "stored-token";
const WHOLE = { mode: "whole" } as const;
const CHANGED = { mode: "changed" } as const;

function enterprise(): ValidGithubBase {
  const base = resolveGithubBase("https://ghe.example.com");
  if (!base.ok) throw new Error("bad test base");
  return base;
}

type Seen = { readonly url: string; readonly auth: string | null };

function client(
  answer: (url: string) => Response | Promise<Response>,
  opts: { base?: ValidGithubBase; timeoutMs?: number; takeTurn?: () => Promise<void> } = {},
) {
  const { base = GITHUB_DOTCOM_BASE, ...rest } = opts;
  const seen: Seen[] = [];
  const fetchImpl = ((url: string, init?: RequestInit) => {
    seen.push({ url, auth: new Headers(init?.headers).get("authorization") });
    return Promise.resolve(answer(url));
  }) as unknown as typeof fetch;
  const { ctx, acquired, penalised } = limiterContext();
  const alerts = alertClient(ctx, { pat: PAT, base }, { ...rest, fetchImpl });
  return { alerts, seen, acquired, penalised };
}

const json = (body: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(body), init);
const refusal =
  (status: number, message: string, headers: Record<string, string> = {}) =>
  () =>
    json({ message }, { status, headers: { "x-ratelimit-remaining": "4000", ...headers } });

describe("the address of a list", () => {
  test.each([
    ["dependabot", `${API}/dependabot/alerts?per_page=100&state=open`],
    ["code", `${API}/code-scanning/alerts?per_page=100&state=open`],
    ["secret", `${API}/secret-scanning/alerts?per_page=100&hide_secret=true&state=open`],
  ] as const)("%s, everything that is open", async (list, url) => {
    const { alerts, seen, acquired } = client(() => json([]));
    expect(await alerts.page(REPO, list, WHOLE, null)).toEqual({
      kind: "page",
      alerts: [],
      next: null,
    });
    expect(seen).toEqual([{ url, auth: `Bearer ${PAT}` }]);
    expect(acquired).toEqual(["github"]);
  });

  test.each([
    ["dependabot", `${API}/dependabot/alerts?per_page=100&sort=updated&direction=desc`],
    ["code", `${API}/code-scanning/alerts?per_page=100&sort=updated&direction=desc`],
    [
      "secret",
      `${API}/secret-scanning/alerts?per_page=100&hide_secret=true&sort=updated&direction=desc`,
    ],
  ] as const)("%s, the last changed first", async (list, url) => {
    const { alerts, seen } = client(() => json([]));
    await alerts.page(REPO, list, CHANGED, null);
    expect(seen.map((s) => s.url)).toEqual([url]);
  });

  test("an Enterprise Server is asked at its own address", async () => {
    const { alerts, seen } = client(() => json([]), { base: enterprise() });
    await alerts.page(REPO, "code", WHOLE, null);
    expect(seen[0]?.url).toBe(
      "https://ghe.example.com/api/v3/repos/Acme/API/code-scanning/alerts?per_page=100&state=open",
    );
  });
});

describe("the next page", () => {
  const linked = (link: string) => () => json([{ number: 1 }], { headers: { link } });

  test.each([
    ["after=Y3Vyc29yOjI%3D", { after: "Y3Vyc29yOjI=" }],
    ["page=3", { page: "3" }],
  ])("%s", async (query, next) => {
    const { alerts } = client(
      linked(`<https://api.github.com/repositories/9/x?${query}>; rel="next"`),
    );
    expect(await alerts.page(REPO, "code", WHOLE, null)).toEqual({
      kind: "page",
      alerts: [{ number: 1 }],
      next,
    });
  });

  test("a link to another host gives only its page number, for Nimbus's own address", async () => {
    const { alerts, seen } = client(
      linked('<https://evil.example/x?page=2&hide_secret=false>; rel="next"'),
    );
    const first = await alerts.page(REPO, "secret", WHOLE, null);
    if (first.kind !== "page") throw new Error("no page");
    await alerts.page(REPO, "secret", WHOLE, first.next);
    expect(seen[1]?.url).toBe(
      `${API}/secret-scanning/alerts?per_page=100&hide_secret=true&state=open&page=2`,
    );
  });

  test.each([
    '<https://api.github.com/x?cursor=2>; rel="next"',
    '<https://api.github.com/x?page=two>; rel="next"',
    '<not an address>; rel="next"',
  ])("%s cannot be followed, so the list was not read", async (link) => {
    const { alerts } = client(linked(link));
    expect((await alerts.page(REPO, "code", WHOLE, null)).kind).toBe("failed");
  });

  test("a value from the answer cannot add a parameter", async () => {
    const { alerts, seen } = client(() => json([]));
    const next: PageNext = { after: "x&hide_secret=false#y" };
    await alerts.page(REPO, "secret", WHOLE, next);
    const url = new URL(seen[0]?.url ?? "");
    expect(url.searchParams.getAll("hide_secret")).toEqual(["true"]);
    expect(url.searchParams.get("after")).toBe("x&hide_secret=false#y");
  });
});

describe("a refusal", () => {
  test.each([
    [403, "Dependabot alerts are disabled for this repository.", "off"],
    [403, "Code scanning is not enabled for this repository.", "off"],
    [403, "Advanced Security must be enabled for this repository to use code scanning.", "off"],
    [404, "no analysis found", "off"],
    [403, "Dependabot alerts are not available for archived repositories.", "off"],
    [404, "Secret scanning is disabled on this repository.", "off"],
    [403, "You are not authorized to read code scanning alerts.", "not_allowed"],
    [403, "Resource not accessible by personal access token", "not_allowed"],
    [403, "Must have admin rights to Repository.", "not_allowed"],
    [403, "You must have push access to view alerts", "not_allowed"],
    [404, "Not Found", "off_or_not_allowed"],
    [410, "Gone", "off_or_not_allowed"],
  ])("%d %s", async (status, message, state) => {
    const { alerts } = client(refusal(status, message));
    expect(await alerts.page(REPO, "code", WHOLE, null)).toEqual({
      kind: "refused",
      state,
    } as never);
  });

  test("an unreadable refusal is a refusal still", async () => {
    const { alerts } = client(() => new Response("<html>", { status: 404 }));
    expect(await alerts.page(REPO, "code", WHOLE, null)).toEqual({
      kind: "refused",
      state: "off_or_not_allowed",
    });
  });

  test("an Enterprise Server without a request limit sends no such header: no rate limit", async () => {
    const { alerts, penalised } = client(
      () => json({ message: "Code scanning is not enabled" }, { status: 403 }),
      { base: enterprise() },
    );
    expect(await alerts.page(REPO, "code", WHOLE, null)).toEqual({ kind: "refused", state: "off" });
    expect(penalised).toEqual([]);
  });
});

describe("what ends the run", () => {
  const ask = {
    page: (a: ReturnType<typeof client>["alerts"]) => a.page(REPO, "secret", WHOLE, null),
    one: (a: ReturnType<typeof client>["alerts"]) => a.one(REPO, "secret", 4),
  };

  test.each(["page", "one"] as const)("%s: 401 is a refused sign-in", async (kind) => {
    const { alerts } = client(refusal(401, "Bad credentials"));
    await expect(ask[kind](alerts)).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  test.each([
    ["page", refusal(403, "x", { "x-ratelimit-remaining": "0" })],
    ["page", refusal(403, "x", { "retry-after": "30" })],
    ["page", refusal(403, "You have exceeded a secondary rate limit")],
    ["page", refusal(429, "x")],
    ["one", refusal(403, "x", { "x-ratelimit-remaining": "0" })],
    ["one", refusal(429, "x")],
  ] as const)("%s: rate limit %#", async (kind, answer) => {
    const { alerts, penalised } = client(answer);
    await expect(ask[kind](alerts)).rejects.toBeInstanceOf(RateLimitError);
    expect(penalised).toHaveLength(1);
  });

  test("an end of the waiting is not a failed list", async () => {
    const over = new Error("waited long enough");
    const { alerts, seen } = client(() => json([]), { takeTurn: () => Promise.reject(over) });
    await expect(ask.page(alerts)).rejects.toBe(over);
    await expect(ask.one(alerts)).rejects.toBe(over);
    expect(seen).toEqual([]);
  });
});

describe("a failure says nothing of the answer", () => {
  const SECRET = "planted";
  const big = `["${SECRET}${"x".repeat(17 * 1024 * 1024)}"]`;

  test.each<[string, () => Response | Promise<Response>, string]>([
    ["500", () => new Response(SECRET, { status: 500 }), "HTTP 500"],
    ["422", () => json({ message: SECRET }, { status: 422 }), "HTTP 422"],
    ["broken JSON", () => new Response(`[{"secret": ${SECRET}`), "was not JSON"],
    ["an object", () => json({ secret: SECRET }), "unexpected shape"],
    ["too large", () => new Response(big), "too large"],
    ["no answer", () => Promise.reject(new Error(SECRET)), "could not be reached"],
    [
      "another host",
      () =>
        new Response(null, { status: 302, headers: { location: `https://x.example/${SECRET}` } }),
      "with a redirect",
    ],
  ])("%s", async (name, answer, words) => {
    const { alerts } = client(answer);
    const got = await alerts.page(REPO, "secret", WHOLE, null);
    if (got.kind !== "failed") throw new Error(`answered ${got.kind}`);
    expect(got.error.message).toStartWith("GitHub secret scanning alerts: ");
    expect(got.error.message).toContain(words);
    expect(
      `${got.error.message}${String(got.error.stack)}${String(got.error.cause)}`,
    ).not.toContain(SECRET);
    // One alert is an object, so only the list is wrong there; the mapper judges what is in it.
    const one = name === "an object" ? "alert" : "unknown";
    expect((await alerts.one(REPO, "secret", 4)).kind).toBe(one);
  });

  test.each([
    ["without what was asked", `${API}-new/secret-scanning/alerts`],
    ["with the value shown", `${API}-new/secret-scanning/alerts?hide_secret=false&state=resolved`],
  ])("a renamed repository's new address %s is asked the same", async (_name, location) => {
    const { alerts, seen } = client((url) =>
      url.includes("-new") ? json([]) : new Response(null, { status: 301, headers: { location } }),
    );
    expect((await alerts.page(REPO, "secret", WHOLE, { page: "2" })).kind).toBe("page");
    const asked = new URL(seen[1]?.url ?? "");
    expect(asked.pathname).toBe("/repos/Acme/API-new/secret-scanning/alerts");
    expect(Object.fromEntries(asked.searchParams)).toEqual({
      per_page: "100",
      hide_secret: "true",
      state: "open",
      page: "2",
    });
  });

  test("a server that does not answer is given up", async () => {
    const { alerts } = client(() => new Promise<Response>(() => {}), { timeoutMs: 20 });
    expect((await alerts.page(REPO, "dependabot", WHOLE, null)).kind).toBe("failed");
  });
});

describe("one alert", () => {
  test.each<[AlertList, string]>([
    ["dependabot", `${API}/dependabot/alerts/4`],
    ["code", `${API}/code-scanning/alerts/4`],
    ["secret", `${API}/secret-scanning/alerts/4?hide_secret=true`],
  ])("%s", async (list, url) => {
    const { alerts, seen, acquired } = client(() => json({ number: 4 }));
    expect(await alerts.one(REPO, list, 4)).toEqual({ kind: "alert", alert: { number: 4 } });
    expect(seen.map((s) => s.url)).toEqual([url]);
    expect(acquired).toEqual(["github"]);
  });

  test("404 is gone, any other refusal says nothing about it", async () => {
    expect(await client(refusal(404, "Not Found")).alerts.one(REPO, "code", 4)).toEqual({
      kind: "gone",
    });
    expect(await client(refusal(403, "disabled")).alerts.one(REPO, "code", 4)).toEqual({
      kind: "unknown",
    });
  });
});
