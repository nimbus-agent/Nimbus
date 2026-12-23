import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import pino from "pino";
import { createWizSyncable, wizOpenIssuesTruncated } from "../../../src/connectors/wiz-sync.ts";
import { LocalIndex } from "../../../src/index/local-index.ts";
import { ProviderRateLimiter } from "../../../src/sync/rate-limiter.ts";
import { buildSyncCapabilities } from "../../../src/sync/sync-capabilities.ts";
import { RateLimitError, type SyncContext, UnauthenticatedError } from "../../../src/sync/types.ts";
import { createMockVault } from "../../../src/vault/mock.ts";
import { requestUrl } from "../../helpers/request-url.ts";

interface RecordedReq {
  method: string;
  path: string;
  auth: string | null;
  variables: Record<string, unknown> | null;
  query: string;
}

interface IssueNode {
  id: string;
  sourceRule?: { id: string; name: string };
  severity?: string;
  status?: string;
  type?: string;
  entitySnapshot?: { id: string; name: string; type: string };
  projects?: Array<{ id: string; name: string }>;
}

interface FakeWizConfig {
  pages: Array<{ nodes: unknown[]; hasNextPage: boolean; endCursor: string | null }>;
  authStatus?: number;
  authHeaders?: Record<string, string>;
  /** The graphql call (0-based) that is answered with this instead of a page. */
  failAt?: { call: number; respond: () => Response };
  authNoToken?: boolean;
  graphqlErrors?: boolean;
}

interface FakeWiz {
  baseUrl: string;
  requests: RecordedReq[];
  stop(): void;
}

function startFakeWiz(config: FakeWizConfig): FakeWiz {
  const requests: RecordedReq[] = [];
  let pageIdx = 0;
  let server: Server | undefined;
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const u = new URL(req.url);
      let variables: Record<string, unknown> | null = null;
      let bodyText = "";
      let query = "";
      if (req.method === "POST") {
        bodyText = await req.text();
      }
      if (u.pathname === "/graphql" && bodyText !== "") {
        try {
          const parsed = JSON.parse(bodyText) as {
            query?: string;
            variables?: Record<string, unknown>;
          };
          query = parsed.query ?? "";
          variables = parsed.variables ?? null;
        } catch {
          variables = null;
        }
      }
      requests.push({
        method: req.method,
        path: u.pathname,
        auth: req.headers.get("authorization"),
        variables,
        query,
      });

      if (u.pathname === "/oauth/token") {
        if (config.authStatus !== undefined && config.authStatus !== 200) {
          return new Response("auth denied", {
            status: config.authStatus,
            headers: config.authHeaders ?? {},
          });
        }
        if (config.authNoToken === true) {
          return Response.json({ token_type: "Bearer", expires_in: 86_400 });
        }
        return Response.json({ access_token: "fake-wiz-token", expires_in: 86_400 });
      }
      if (u.pathname === "/graphql") {
        if (config.graphqlErrors === true) {
          return Response.json({ errors: [{ message: "field 'issues' is not defined" }] });
        }
        const calls = requests.filter((r) => r.path === "/graphql").length;
        if (config.failAt?.call === calls - 1) return config.failAt.respond();
        const page = config.pages[pageIdx] ?? { nodes: [], hasNextPage: false, endCursor: null };
        pageIdx += 1;
        return Response.json({
          data: {
            issues: {
              nodes: page.nodes,
              pageInfo: { hasNextPage: page.hasNextPage, endCursor: page.endCursor },
            },
          },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const baseUrl = `http://${server.hostname}:${server.port}`;
  return { baseUrl, requests, stop: () => server?.stop(true) };
}

interface Harness {
  vault: ReturnType<typeof createMockVault>;
  db: Database;
  ctx: SyncContext;
  fake: FakeWiz;
  cleanup: () => void;
}

function startHarness(config: FakeWizConfig): Harness {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const vault = createMockVault();
  const fake = startFakeWiz(config);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = requestUrl(input);
    const rewritten = url
      .replace("https://auth.app.wiz.io", fake.baseUrl)
      .replace("https://api.app.wiz.io", fake.baseUrl);
    return originalFetch(rewritten, init);
  };
  return {
    db,
    vault,
    fake,
    cleanup: () => {
      globalThis.fetch = originalFetch;
      fake.stop();
      db.close();
    },
    ctx: {
      ...buildSyncCapabilities({ vault, db, depth: "full" }, "wiz"),
      logger: pino({ level: "silent" }),
      rateLimiter: new ProviderRateLimiter(),
    },
  };
}

function issue(over: Partial<IssueNode> & { id: string }): IssueNode {
  return {
    sourceRule: { id: "rule-1", name: "Publicly exposed bucket" },
    severity: "HIGH",
    status: "OPEN",
    type: "TOXIC_COMBINATION",
    entitySnapshot: { id: "ent-1", name: "prod-bucket", type: "BUCKET" },
    projects: [{ id: "proj-1", name: "Payments" }],
    ...over,
  };
}

/** The production limits would make a 22-page test wait; they have their own tests. */
class NoWait extends ProviderRateLimiter {
  override async acquire(): Promise<void> {}
}

describe("wiz-sync against Bun.serve fake API", () => {
  let h: Harness | undefined;
  afterEach(() => {
    h?.cleanup();
    h = undefined;
  });

  async function withCreds(harness: Harness): Promise<void> {
    await harness.vault.set("wiz.client_id", "client-abc");
    await harness.vault.set("wiz.client_secret", "secret-xyz");
  }

  test("authenticates then walks issues and upserts well-formed rows", async () => {
    h = startHarness({
      pages: [
        {
          nodes: [issue({ id: "iss-1" }), issue({ id: "iss-2", severity: "CRITICAL" })],
          hasNextPage: false,
          endCursor: null,
        },
      ],
    });
    await withCreds(h);

    const syncable = createWizSyncable({ ensureWizMcpRunning: async () => {} });
    const result = await syncable.sync(h.ctx, null);

    expect(result.itemsUpserted).toBe(2);
    expect(result.hasMore).toBe(false);
    expect(result.cursor?.startsWith("nimbus-wiz1:")).toBe(true);

    const authCalls = h.fake.requests.filter((r) => r.path === "/oauth/token");
    expect(authCalls).toHaveLength(1);
    const gqlCalls = h.fake.requests.filter((r) => r.path === "/graphql");
    expect(gqlCalls.length).toBeGreaterThan(0);
    for (const r of gqlCalls) {
      expect(r.auth).toBe("Bearer fake-wiz-token");
    }
    const firstGql = gqlCalls[0];
    if (firstGql === undefined) throw new Error("expected a graphql call");
    expect(gqlCalls.map((r) => r.variables?.["filterBy"])).toEqual([
      { status: ["OPEN", "IN_PROGRESS"] },
      { status: ["RESOLVED", "REJECTED"] },
    ]);
    expect(firstGql.query).toContain("issues: issuesV2(");
    for (const rule of ["Control", "CloudEventRule", "CloudConfigurationRule"]) {
      expect(firstGql.query).toContain(`... on ${rule} {`);
    }
    expect(firstGql.query).not.toMatch(/\bentity \{/);

    const rows = h.db
      .query<{ external_id: string; title: string; metadata: string }, []>(
        "SELECT external_id, title, metadata FROM item WHERE service = 'wiz' ORDER BY external_id",
      )
      .all();
    expect(rows.map((r) => r.external_id)).toEqual(["iss-1", "iss-2"]);
    const first = JSON.parse(rows[0]?.metadata ?? "{}") as Record<string, unknown>;
    expect(first["severity"]).toBe("HIGH");
    expect(first["entity_name"]).toBe("prod-bucket");
    expect(first["source_rule_name"]).toBe("Publicly exposed bucket");
    const second = JSON.parse(rows[1]?.metadata ?? "{}") as Record<string, unknown>;
    expect(second["severity"]).toBe("CRITICAL");
  });

  test("follows pageInfo.endCursor across pages, passing `after` on the second call", async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => issue({ id: `iss-${String(i)}` }));
    h = startHarness({
      pages: [
        { nodes: fullPage, hasNextPage: true, endCursor: "cursor-2" },
        { nodes: [issue({ id: "iss-last" })], hasNextPage: false, endCursor: null },
      ],
    });
    await withCreds(h);

    const syncable = createWizSyncable({ ensureWizMcpRunning: async () => {} });
    const result = await syncable.sync(h.ctx, null);

    expect(result.itemsUpserted).toBe(101);
    const gqlCalls = h.fake.requests.filter((r) => r.path === "/graphql");
    expect(gqlCalls).toHaveLength(3);
    expect(gqlCalls[0]?.variables?.["after"]).toBeNull();
    expect(gqlCalls[1]?.variables?.["after"]).toBe("cursor-2");
  });

  test("skips nodes that fail to map (missing id) without aborting the page", async () => {
    h = startHarness({
      pages: [
        {
          nodes: [issue({ id: "ok-1" }), { severity: "HIGH" }, issue({ id: "ok-2" })],
          hasNextPage: false,
          endCursor: null,
        },
      ],
    });
    await withCreds(h);

    const syncable = createWizSyncable({ ensureWizMcpRunning: async () => {} });
    const result = await syncable.sync(h.ctx, null);
    expect(result.itemsUpserted).toBe(2);
  });

  test("noop when wiz credentials are unset — no auth or graphql calls", async () => {
    h = startHarness({ pages: [] });
    const syncable = createWizSyncable({ ensureWizMcpRunning: async () => {} });
    const result = await syncable.sync(h.ctx, null);
    expect(result.itemsUpserted).toBe(0);
    expect(h.fake.requests).toHaveLength(0);
  });

  const run = async (config: FakeWizConfig) => {
    h = startHarness(config);
    await withCreds(h);
    return createWizSyncable({ ensureWizMcpRunning: async () => {} }).sync(
      { ...h.ctx, rateLimiter: new NoWait() },
      null,
    );
  };
  const thrown = (config: FakeWizConfig): Promise<unknown> =>
    run(config).then(
      () => undefined,
      (e: unknown) => e,
    );
  const graphqlCalls = () => h?.fake.requests.filter((r) => r.path === "/graphql").length;
  const page = (id: string, hasNextPage = false) => ({
    nodes: [issue({ id })],
    hasNextPage,
    endCursor: hasNextPage ? `after-${id}` : null,
  });

  test("a failed login is a failed sync, and no issues query is made", async () => {
    for (const authStatus of [401, 403]) {
      expect(await thrown({ pages: [], authStatus })).toBeInstanceOf(UnauthenticatedError);
      expect(graphqlCalls()).toBe(0);
      h?.cleanup();
    }
    const limited = await thrown({
      pages: [],
      authStatus: 429,
      authHeaders: { "retry-after": "600" },
    });
    expect(limited).toBeInstanceOf(RateLimitError);
    const waitMs = (limited as RateLimitError).retryAfter.getTime() - Date.now();
    expect(waitMs).toBeGreaterThan(500_000);
    h?.cleanup();
    expect(String(await thrown({ pages: [], authStatus: 500 }))).toContain("HTTP 500");
    h?.cleanup();
    expect(String(await thrown({ pages: [], authNoToken: true }))).toContain("no access token");
    expect(graphqlCalls()).toBe(0);
  });

  test("a refused query is a failed sync that names the reason, made safe", async () => {
    expect(String(await thrown({ pages: [], graphqlErrors: true }))).toContain(
      "field 'issues' is not defined",
    );
    h?.cleanup();
    const message = `a\u202eb\u2028c\n${"x".repeat(500)}`;
    const respond = () => Response.json({ errors: [{ message }] });
    const text = String(await thrown({ pages: [], failAt: { call: 0, respond } }));
    expect(text).toContain("a b c");
    expect(text).not.toMatch(/[\u202e\u2028\n]/);
    expect(text.length).toBeLessThan(300);
  });

  test("a later page, or the closed walk, failing fails the sync and keeps what was read", async () => {
    for (const [pages, call] of [
      [[page("a", true)], 1],
      [[page("a")], 1],
    ] as const) {
      const respond = () => new Response("no", { status: 503 });
      expect(String(await thrown({ pages: [...pages], failAt: { call, respond } }))).toContain(
        "HTTP 503",
      );
      const n = h?.db.query("SELECT COUNT(*) AS n FROM item WHERE service = 'wiz'").get();
      expect(n).toEqual({ n: 1 });
      h?.cleanup();
    }
    h = undefined;
  });

  test("a walk cut at the cap is recorded; the closed walk still runs", async () => {
    const pages = Array.from({ length: 20 }, (_, i) => page(`open-${String(i)}`, true));
    const cut = await run({ pages: [...pages, page("closed")] });
    expect(cut.truncated).toBe("wiz_open_cap");
    expect(wizOpenIssuesTruncated(cut.cursor)).toBe(true);
    expect(cut.itemsUpserted).toBe(21);
    h?.cleanup();
    const closedCut = await run({ pages: [page("open"), ...pages] });
    expect(closedCut.truncated).toBe("wiz_closed_cap");
    expect(wizOpenIssuesTruncated(closedCut.cursor)).toBe(false);
    h?.cleanup();
    const whole = await run({ pages: [page("open"), page("closed")] });
    expect(whole.truncated).toBeUndefined();
    expect(wizOpenIssuesTruncated(whole.cursor)).toBe(false);
  });

  test("a cursor that does not say reads as not known", () => {
    const old = `nimbus-wiz1:${Buffer.from('{"pass":1}').toString("base64url")}`;
    for (const c of [null, "", "other:abc", old]) {
      expect(wizOpenIssuesTruncated(c)).toBeUndefined();
    }
  });
});
