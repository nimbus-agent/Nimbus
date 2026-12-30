import { describe, expect, test } from "bun:test";
import { RateLimitError, SyncRequestFailedError, UnauthenticatedError } from "../../sync/types.ts";
import { AdoNotAllowed, adoRequest } from "./request.ts";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const CREDS = { org: "acme-secret-org", token: ["made", "up", "token"].join("-") };

type Call = { url: string; init: RequestInit };

function answering(res: () => Response | Promise<Response>): { calls: Call[]; fetch: typeof run } {
  const calls: Call[] = [];
  const run = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    return await res();
  };
  return { calls, fetch: run };
}

const json = (body: unknown, headers: Record<string, string> = {}, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8; api-version=7.1", ...headers },
  });

const ask = (fetch: ReturnType<typeof answering>["fetch"], creds = CREDS) =>
  adoRequest(
    creds,
    { path: ["_apis", "projects"] },
    { what: "Azure DevOps projects", fetch, now: () => NOW },
  );

async function failure(res: () => Response | Promise<Response>): Promise<unknown> {
  try {
    await ask(answering(res).fetch);
  } catch (err) {
    return err;
  }
  throw new Error("the request did not fail");
}

describe("what is sent", () => {
  test("the token goes as the password, to the one host, with every path part encoded", async () => {
    const a = answering(() => json({ value: [] }));
    await adoRequest(
      CREDS,
      { path: ["Pay/../Team", "_apis", "wit"], query: { $top: "5", x: "a&b" } },
      { what: "x", fetch: a.fetch, now: () => NOW },
    );
    const [call] = a.calls;
    expect(call?.url).toBe(
      "https://dev.azure.com/acme-secret-org/Pay%2F..%2FTeam/_apis/wit?%24top=5&x=a%26b&api-version=7.1",
    );
    const headers = new Headers(call?.init.headers);
    expect(headers.get("authorization")).toBe(`Basic ${btoa(`:${CREDS.token}`)}`);
    expect(headers.get("accept")).toBe("application/json");
    expect(call?.init.redirect).toBe("manual");
    expect(call?.init.method).toBe("GET");
  });

  test("a path part that is only dots is refused before anything is sent", async () => {
    const a = answering(() => json({}));
    await expect(
      adoRequest(CREDS, { path: ["..", "_apis"] }, { what: "x", fetch: a.fetch, now: () => NOW }),
    ).rejects.toBeInstanceOf(SyncRequestFailedError);
    expect(a.calls).toHaveLength(0);
  });

  test("a body makes it a POST, and another version can be asked for", async () => {
    const a = answering(() => json({}));
    await adoRequest(
      CREDS,
      { path: ["_apis", "x"], body: { ids: [1] }, apiVersion: "7.1-preview" },
      { what: "x", fetch: a.fetch, now: () => NOW },
    );
    expect(a.calls[0]?.init.method).toBe("POST");
    expect(a.calls[0]?.init.body).toBe('{"ids":[1]}');
    expect(new Headers(a.calls[0]?.init.headers).get("content-type")).toBe("application/json");
    expect(a.calls[0]?.url).toEndWith("api-version=7.1-preview");
  });

  test("an empty token sends no Authorization", async () => {
    const a = answering(() => json({}));
    await ask(a.fetch, { ...CREDS, token: "" });
    expect(new Headers(a.calls[0]?.init.headers).has("authorization")).toBe(false);
  });
});

describe("what comes back", () => {
  test("the body, the page mark and no wait", async () => {
    const got = await ask(
      answering(() => json({ value: [1] }, { "x-ms-continuationtoken": "p2" })).fetch,
    );
    expect(got).toEqual({ data: { value: [1] }, continuationToken: "p2", waitUntil: null });
  });

  test.each([
    [{ "retry-after": "30" }, 30_000],
    [{ "x-ratelimit-delay": "1.5" }, 1500],
    [{ "retry-after": "2", "x-ratelimit-delay": "7.25" }, 7250],
  ])("a good answer with %p asks to wait", async (headers, ms) => {
    const got = await ask(answering(() => json({}, headers)).fetch);
    expect(got.waitUntil?.getTime()).toBe(NOW + ms);
  });

  test.each([
    [{ "x-ratelimit-delay": "0" }],
    [{ "x-ratelimit-delay": "soon" }],
    [{ "x-ratelimit-delay": "-3" }],
  ])("%p asks for no wait", async (headers) => {
    expect((await ask(answering(() => json({}, headers)).fetch)).waitUntil).toBeNull();
  });
});

describe("what a refusal means", () => {
  const signInPage = (): Response =>
    new Response("<html>Object moved</html>", {
      status: 302,
      headers: {
        location: "https://spsprodcus4.vssps.visualstudio.com/_signin?realm=dev.azure.com",
      },
    });

  test.each([
    ["the redirect to the sign-in page", signInPage],
    ["a 401", () => json({}, {}, 401)],
    ["a 203", () => new Response("<html>sign in</html>", { status: 203 })],
  ])("%s: sign in again", async (_name, res) => {
    expect(await failure(res)).toBeInstanceOf(UnauthenticatedError);
  });

  test("a 403 is a missing right, not a dead token", async () => {
    expect(await failure(() => json({}, {}, 403))).toBeInstanceOf(AdoNotAllowed);
  });

  test.each([[429], [503]])("a %d with a time waits until then", async (status) => {
    const err = await failure(() => json({}, { "retry-after": "90" }, status));
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfter.getTime()).toBe(NOW + 90_000);
  });

  test("a 429 without a time waits a minute; a 503 without one is a failure", async () => {
    const err = await failure(() => json({}, {}, 429));
    expect((err as RateLimitError).retryAfter.getTime()).toBe(NOW + 60_000);
    expect(await failure(() => json({}, {}, 503))).toBeInstanceOf(SyncRequestFailedError);
  });

  test.each([
    ["a page of HTML", () => new Response("<html></html>", { status: 200 }), "was not JSON"],
    ["a list", () => json([1]), "unexpected shape"],
    ["a 500", () => json({}, {}, 500), "HTTP 500"],
    ["too much", () => json({}, { "content-length": "99999999" }), "too large"],
    [
      "nothing",
      () => {
        throw new TypeError("connect ECONNREFUSED dev.azure.com/acme-secret-org");
      },
      "could not be reached",
    ],
  ])("%s", async (_name, res, words) => {
    const err = await failure(res);
    expect(err).toBeInstanceOf(SyncRequestFailedError);
    expect((err as Error).message).toContain(words);
  });

  test("no message names the organization, the token or an address", async () => {
    const all = [
      signInPage,
      () => json({}, {}, 403),
      () => json({}, {}, 500),
      () => json({}, {}, 429),
    ];
    for (const res of all) {
      const text = String(await failure(res));
      expect(text).not.toContain(CREDS.org);
      expect(text).not.toContain(CREDS.token);
      expect(text).not.toContain("http");
    }
  });

  test("a stopped request rejects with the caller's reason", async () => {
    const stop = new AbortController();
    const hanging = (_url: string, init: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const got = adoRequest(
      CREDS,
      { path: ["_apis"] },
      { what: "x", fetch: hanging, signal: stop.signal, now: () => NOW },
    );
    stop.abort(new Error("stopped by the owner"));
    await expect(got).rejects.toThrow("stopped by the owner");
  });
});
