import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createAzureSyncable } from "../../../src/connectors/azure-sync.ts";
import { SyncRequestFailedError } from "../../../src/sync/types.ts";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";

const APP = {
  "azure.tenant_id": "11111111-1111-1111-1111-111111111111",
  "azure.client_id": "az-stub-client-id",
  "azure.client_secret": "az-stub-client-secret",
} as const;
const LOGIN = "https://login.microsoftonline.com/";
const LIST = "https://management.azure.com/subscriptions?api-version=2022-12-01";
const PASS_1_CURSOR = `nimbus-az1:${Buffer.from('{"pass":1}', "utf8").toString("base64url")}`;

type Answer = () => Response | Promise<Response>;

describe("azure-sync", () => {
  let fixture: ConnectorSyncFixture;
  let requests: { url: string; init: RequestInit }[];
  let warnings: unknown[][];
  let answers: Map<string, Answer>;
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    fixture = createConnectorSyncFixture();
    fixture.spawnMock.install();
    requests = [];
    warnings = [];
    answers = new Map([[LOGIN, () => Response.json({ access_token: "tok" })]]);
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, init: init ?? {} });
      const answer = answers.get(url.startsWith(LOGIN) ? LOGIN : url);
      if (answer === undefined) throw new Error("connection refused");
      return answer();
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    expect(fixture.spawnMock.calls).toHaveLength(0); // no `az`, on any path
    fixture.cleanup();
  });

  const sync = async (cursor: string | null = null) => {
    const ctx = fixture.createSyncContext("azure");
    const log = (...args: unknown[]): void => void warnings.push(args);
    return createAzureSyncable({ ensureAzureMcpRunning: async () => {} }).sync(
      { ...ctx, logger: { ...ctx.logger, warn: log, info: log } as unknown as typeof ctx.logger },
      cursor,
    );
  };
  const saveApp = async (without?: string): Promise<void> => {
    for (const [key, value] of Object.entries(APP)) {
      if (key !== without) await fixture.vault.set(key, value);
    }
  };
  const failure = async (): Promise<SyncRequestFailedError> => {
    const err = await sync().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyncRequestFailedError);
    return err as SyncRequestFailedError;
  };
  const stored = () =>
    fixture.db
      .query<{ external_id: string; title: string; body_preview: string; metadata: string }, []>(
        "SELECT external_id, title, body_preview, metadata FROM item WHERE service = 'azure' ORDER BY external_id",
      )
      .all();
  const ids = () => stored().map((r) => r.external_id);
  const page = (names: readonly string[], nextLink?: string): Answer => {
    const value = names.map((n) => ({ subscriptionId: n, displayName: `Name ${n}` }));
    return () => Response.json({ value, ...(nextLink === undefined ? {} : { nextLink }) });
  };

  test.each(Object.keys(APP))("without %s it is not configured: nothing is asked", async (key) => {
    await saveApp(key);
    await fixture.vault.set(key, "  ");
    const res = await sync("kept");
    expect(res).toMatchObject({ cursor: "kept", itemsUpserted: 0 });
    expect(requests).toHaveLength(0);
  });

  test("signs in as the saved app and stores every subscription it can read", async () => {
    await saveApp();
    answers.set(LIST, page(["sub-a", "sub-b"]));
    const res = await sync();
    expect(res).toMatchObject({ itemsUpserted: 2, cursor: PASS_1_CURSOR, hasMore: false });
    expect(res.bytesTransferred).toBeGreaterThan(0);
    expect(res.truncated).toBeUndefined();
    expect(ids()).toEqual(["sub-a", "sub-b"]);
    expect(stored()[0]).toMatchObject({ title: "Name sub-a", body_preview: "sub-a" });
    expect(JSON.parse(stored()[0]?.metadata ?? "{}")).toMatchObject({ subscriptionId: "sub-a" });

    const [token, list] = requests;
    expect(token?.url).toBe(`${LOGIN}${APP["azure.tenant_id"]}/oauth2/v2.0/token`);
    const form = new URLSearchParams(String(token?.init.body));
    expect(form.get("client_id")).toBe(APP["azure.client_id"]);
    expect(form.get("scope")).toBe("https://management.azure.com/.default");
    expect(list?.url).toBe(LIST);
    expect(new Headers(list?.init.headers).get("authorization")).toBe("Bearer tok");
  });

  test("an entry without an id is skipped, and one without a name is called by its id", async () => {
    await saveApp();
    const value = [{ displayName: "no id" }, "odd", { subscriptionId: "sub-x" }];
    answers.set(LIST, () => Response.json({ value }));
    expect((await sync()).itemsUpserted).toBe(1);
    expect(stored()).toMatchObject([{ external_id: "sub-x", title: "sub-x" }]);
  });

  test("an app with no subscription is a success, and the log names the role", async () => {
    await saveApp();
    answers.set(LIST, page([]));
    expect(await sync()).toMatchObject({ itemsUpserted: 0, cursor: PASS_1_CURSOR });
    expect(JSON.stringify(warnings)).toContain("Reader role");
  });

  test.each([
    ["a refused app", () => Response.json({ error: "invalid_client" }, { status: 401 })],
    ["a sign-in that is down", () => new Response("", { status: 503 })],
  ])("%s fails the run without asking for the list, and no secret is told", async (_n, answer) => {
    await saveApp();
    answers.set(LOGIN, answer);
    expect((await failure()).message).toBe("azure: could not sign in");
    expect(requests).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(JSON.stringify(warnings)).not.toContain(APP["azure.client_secret"]);
  });

  test.each<[string, Answer]>([
    ["HTTP 403", () => Response.json({ error: { message: "tenant secret-ish" } }, { status: 403 })],
    ["the answer was not JSON", () => new Response("<html>")],
    ["the answer had an unexpected shape", () => Response.json({ value: "x" })],
    ["the answer had an unexpected shape", () => Response.json([1])],
    ["the service could not be reached", () => Promise.reject(new Error("socket az-stub"))],
    [
      "the service answered with a redirect, which is not followed",
      () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
    ],
  ])("the first page: %s", async (text, answer) => {
    await saveApp();
    answers.set(LIST, answer);
    expect((await failure()).message).toBe(`azure subscriptions: ${text}`);
    expect(ids()).toEqual([]);
  });

  test("follows the next page, and a later page that fails keeps what was read", async () => {
    await saveApp();
    const two = `${LIST}&$skiptoken=2`;
    const three = `${LIST}&$skiptoken=3`;
    answers.set(LIST, page(["sub-a"], two));
    answers.set(two, page(["sub-b"], three));
    answers.set(three, () => new Response("", { status: 500 }));
    expect(await sync()).toMatchObject({ itemsUpserted: 2, truncated: "azure_later_page_failed" });
    expect(ids()).toEqual(["sub-a", "sub-b"]);
    expect(JSON.stringify(warnings)).toContain("azure subscriptions: HTTP 500");
  });

  test.each([
    ["another host", "https://evil.example/subscriptions"],
    ["plain http", LIST.replace("https:", "http:")],
    ["the page just read", LIST],
  ])("a next link to %s is not followed", async (_name, link) => {
    await saveApp();
    answers.set(LIST, page(["sub-a"], link));
    expect(await sync()).toMatchObject({
      itemsUpserted: 1,
      truncated: "azure_next_link_refused",
    });
    expect(requests).toHaveLength(2);
    expect(warnings).toHaveLength(1);
  });

  test("reads at most ten pages", async () => {
    await saveApp();
    const link = (n: number): string => (n === 0 ? LIST : `${LIST}&$skiptoken=${String(n)}`);
    for (let n = 0; n < 12; n++) answers.set(link(n), page([`sub-${String(n)}`], link(n + 1)));
    expect(await sync()).toMatchObject({ itemsUpserted: 10, truncated: "azure_page_cap" });
    expect(warnings).toHaveLength(1);
  });

  test("an error that is not a failed request is not swallowed on a later page", async () => {
    await saveApp();
    const two = `${LIST}&$skiptoken=2`;
    answers.set(LIST, page(["sub-a"], two));
    answers.set(two, page(["sub-b"]));
    let acquired = 0;
    const acquire = fixture.rateLimiter.acquire.bind(fixture.rateLimiter);
    fixture.rateLimiter.acquire = async (provider) => {
      if (++acquired === 2) throw new Error("limiter closed");
      return acquire(provider);
    };
    await expect(sync()).rejects.toThrow("limiter closed");
  });
});
