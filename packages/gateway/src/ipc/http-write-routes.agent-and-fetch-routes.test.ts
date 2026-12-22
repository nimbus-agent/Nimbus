import { describe, expect, it, test } from "bun:test";
import { openSeededInMemoryDb } from "../../test/helpers/migrated-db-seed.ts";
import type { AgentHttpInvoker } from "../agent-runs/agent-http-invoke.ts";
import type { ApiScope } from "../clips/api-scopes.ts";
import type { TargetedFetchOutcome } from "../sync/targeted-fetch.ts";
import { HttpWriteRateLimiter } from "./http-rate-limit.ts";
import {
  dispatchWriteRoute,
  ROUTE_ITEMS_FETCH,
  WRITE_ROUTE_ALLOWLIST,
  type WriteRouteContext,
} from "./http-write-routes.ts";

// --- POST /v1/agents/{agent} (I13 write surface) -------------------------------------------
//
// Exercised through `dispatchWriteRoute` with a FAKE AgentsWriteSurface rather than a real server:
// the property under test is the route wiring — auth, scope, status mapping, Retry-After — not the
// agent machinery, which has its own suite. The end-to-end path gets a real server separately.

const AGENT_TOKEN = "agents-route-token-0123456789abcdef0123456789ab";

function agentsContext(
  invoke: AgentHttpInvoker,
  scopes: readonly ApiScope[] = ["agents"],
): WriteRouteContext {
  return {
    writeDb: openSeededInMemoryDb(44),
    expectedToken: "",
    rateLimiter: new HttpWriteRateLimiter({ maxRequests: 60, windowMs: 60_000 }),
    nowMs: () => 1_700_000_000_000,
    knownServices: (): readonly string[] => [],
    agents: {
      verifyToken: async (presented: string) =>
        presented === AGENT_TOKEN ? { label: "chrome-work", scopes } : null,
      invoke,
    },
  };
}

function agentReq(path: string, token: string | null = AGENT_TOKEN): Request {
  return new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ topicOrFile: "auth.ts" }),
  });
}

const okInvoke: AgentHttpInvoker = async () => ({ ok: true, runId: "expert_1_abcd1234" });

describe("POST /v1/agents/{agent}", () => {
  it("returns 202 and the run id for an agents-scoped token", async () => {
    const res = await dispatchWriteRoute(agentReq("/v1/agents/expert"), agentsContext(okInvoke));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ runId: "expert_1_abcd1234" });
  });

  it("passes the VERIFIED token label through as the invoker's client label", async () => {
    // That label becomes caller.clientId on the egress row. If the route passed anything
    // caller-supplied, the ledger would record an assertion rather than an observation.
    const seenLabels: string[] = [];
    const capture: AgentHttpInvoker = async (_a, _p, label) => {
      seenLabels.push(label);
      return { ok: true, runId: "expert_1_abcd1234" };
    };
    await dispatchWriteRoute(agentReq("/v1/agents/expert"), agentsContext(capture));
    expect(seenLabels).toEqual(["chrome-work"]);
  });

  it("passes the body through VERBATIM — no params are built here", async () => {
    let seenParams: unknown = null;
    const capture: AgentHttpInvoker = async (_a, params) => {
      seenParams = params;
      return { ok: true, runId: "expert_1_abcd1234" };
    };
    await dispatchWriteRoute(agentReq("/v1/agents/expert"), agentsContext(capture));
    expect(seenParams).toEqual({ topicOrFile: "auth.ts" });
  });

  it("is 401 for an unknown token, NOT 403", async () => {
    // Authentication failure must stay distinguishable from authorization failure: a client that
    // sees 401 re-pairs, a client that sees 403 asks for a scope. Collapsing them misroutes both.
    const res = await dispatchWriteRoute(
      agentReq("/v1/agents/expert", "wrong-token"),
      agentsContext(okInvoke),
    );
    expect(res.status).toBe(401);
  });

  it("is 403 insufficient_scope for a clip+briefs token", async () => {
    const res = await dispatchWriteRoute(
      agentReq("/v1/agents/expert"),
      agentsContext(okInvoke, ["clip", "briefs"]),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "insufficient_scope",
      required: "agents",
      granted: ["clip", "briefs"],
    });
  });

  it("is 404 unknown_agent when the invoker refuses the name", async () => {
    const refuse: AgentHttpInvoker = async () => ({ ok: false, reason: "unknown_agent" });
    const res = await dispatchWriteRoute(agentReq("/v1/agents/preflight"), agentsContext(refuse));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown_agent" });
  });

  it("is 400 invalid_params with the validator's own message", async () => {
    const refuse: AgentHttpInvoker = async () => ({
      ok: false,
      reason: "invalid_params",
      detail: "topicOrFile must be a string",
    });
    const res = await dispatchWriteRoute(agentReq("/v1/agents/expert"), agentsContext(refuse));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "invalid_params",
      detail: "topicOrFile must be a string",
    });
  });

  it("is 429 WITH Retry-After when the run store is at capacity", async () => {
    // Two different 429s reach a client from this route: the per-token rate limiter's and this
    // capacity refusal. A client backing off by Retry-After must not have to know which it got.
    const busy: AgentHttpInvoker = async () => ({
      ok: false,
      reason: "busy",
      activeRuns: 3,
      oldestExpiresInSeconds: 42,
    });
    const res = await dispatchWriteRoute(agentReq("/v1/agents/expert"), agentsContext(busy));
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("1");
    expect(await res.json()).toEqual({ error: "busy", activeRuns: 3, oldestExpiresInSeconds: 42 });
  });

  it("omits oldestExpiresInSeconds when the store cannot support a number", async () => {
    const busy: AgentHttpInvoker = async () => ({
      ok: false,
      reason: "busy",
      activeRuns: 3,
      oldestExpiresInSeconds: null,
    });
    const res = await dispatchWriteRoute(agentReq("/v1/agents/expert"), agentsContext(busy));
    expect(await res.json()).toEqual({ error: "busy", activeRuns: 3 });
    // The header is still present: the client's instruction does not depend on the context field.
    expect(res.headers.get("Retry-After")).toBe("1");
  });

  it("is 500 with NO run when the egress append fails — I29 fail-closed", async () => {
    const throwing: AgentHttpInvoker = async () => {
      throw new Error("egress_ledger is gone");
    };
    const res = await dispatchWriteRoute(agentReq("/v1/agents/expert"), agentsContext(throwing));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal_error" });
  });

  it("404s when the agents seam is absent, naming the cause", async () => {
    // Built WITHOUT the key rather than with `agents: undefined` — the codebase runs
    // exactOptionalPropertyTypes, under which those are different types, and the absent-key form is
    // what production actually produces (the seam is spread in only when it is wired).
    const { agents: _omitted, ...withoutAgents } = agentsContext(okInvoke);
    const res = await dispatchWriteRoute(agentReq("/v1/agents/expert"), withoutAgents);
    expect(res.status).toBe(404);
    expect((await res.json()) as { error: string }).toMatchObject({ error: "agents_disabled" });
  });

  it("audits every refusal, not only the auth failures", async () => {
    // The clip and brief handlers record their 400 validation refusals too, so the agent route
    // matching only its 401/403 would have left an owner blind to a caller enumerating agent names
    // or hammering a saturated run store.
    const cases: Array<{ invoke: AgentHttpInvoker; code: number; reason: string }> = [
      {
        invoke: async () => ({ ok: false, reason: "unknown_agent" }),
        code: 404,
        reason: "unknown_agent",
      },
      {
        invoke: async () => ({
          ok: false,
          reason: "busy",
          activeRuns: 3,
          oldestExpiresInSeconds: null,
        }),
        code: 429,
        reason: "busy",
      },
      {
        invoke: async () => ({ ok: false, reason: "invalid_params", detail: "bad" }),
        code: 400,
        reason: "invalid_params",
      },
    ];
    for (const c of cases) {
      const ctx = agentsContext(c.invoke);
      await dispatchWriteRoute(agentReq("/v1/agents/expert"), ctx);
      const rows = ctx.writeDb
        .query("SELECT action_json FROM audit_log ORDER BY id DESC LIMIT 1")
        .all() as Array<{ action_json: string }>;
      const parsed = JSON.parse(rows[0]?.action_json ?? "{}") as {
        result_code: number;
        reason: string;
      };
      expect({ code: parsed.result_code, reason: parsed.reason }).toEqual({
        code: c.code,
        reason: c.reason,
      });
    }
  });

  it("405s every non-POST method on the invoke path rather than falling through", async () => {
    // GET is the method a reader most expects here, since the two agent READ routes live under
    // /v1/agents — but they are matched in the fetch handler, so a GET that reaches this dispatcher
    // must not silently fall through to something else. PUT and DELETE cover the other write verbs
    // dispatchWriteRoute accepts.
    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      const req = new Request("http://127.0.0.1/v1/agents/expert", { method });
      const res = await dispatchWriteRoute(req, agentsContext(okInvoke));
      expect({ method, status: res.status }).toEqual({ method, status: 405 });
      expect(res.headers.get("Allow")).toBe("POST");
    }
  });

  it("does not match a path with extra segments or a non-alpha name", async () => {
    for (const path of ["/v1/agents", "/v1/agents/expert/extra", "/v1/agents/ex-pert"]) {
      const res = await dispatchWriteRoute(agentReq(path), agentsContext(okInvoke));
      expect({ path, status: res.status }).toEqual({ path, status: 404 });
    }
  });
});

// --- POST /v1/items/fetch (I13 write surface) ----------------------------------------------
//
// Exercised through `dispatchWriteRoute` with a FAKE FetchWriteSurface rather than a real
// targetedFetch/server — the property under test is the route wiring — auth, scope, the
// missing_url 400, and 200-for-every-outcome — not the fetch-host-boundary/connector machinery,
// which has its own suite (sync/targeted-fetch.test.ts, sync/fetch-host-boundary.test.ts). The
// end-to-end path (real server, real scope enforcement) gets its own suite at
// test/integration/http/items-fetch-route.test.ts.

const FETCH_TOKEN = "fetch-route-token-0123456789abcdef0123456789ab";

function fetchContext(
  fetchItem: (url: string) => Promise<TargetedFetchOutcome>,
  scopes: readonly ApiScope[] = ["fetch"],
): WriteRouteContext {
  return {
    writeDb: openSeededInMemoryDb(45),
    expectedToken: "",
    rateLimiter: new HttpWriteRateLimiter({ maxRequests: 60, windowMs: 60_000 }),
    nowMs: () => 1_700_000_000_000,
    knownServices: (): readonly string[] => [],
    fetch: {
      verifyToken: async (presented: string) =>
        presented === FETCH_TOKEN ? { label: "chrome-work", scopes } : null,
      fetchItem,
    },
  };
}

function fetchReq(
  body: unknown = { url: "https://github.com/o/r/pull/1" },
  token: string | null = FETCH_TOKEN,
): Request {
  return new Request("http://127.0.0.1/v1/items/fetch", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
}

const okIndexed: (url: string) => Promise<TargetedFetchOutcome> = async () => ({
  status: "indexed",
  itemId: "github:o/r#1",
});

describe("POST /v1/items/fetch", () => {
  it("returns 200 indexed for a fetch-scoped token", async () => {
    const res = await dispatchWriteRoute(fetchReq(), fetchContext(okIndexed));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "indexed", itemId: "github:o/r#1" });
  });

  it.each<TargetedFetchOutcome>([
    { status: "not_found", reason: "absent" },
    { status: "unsupported_url" },
    { status: "no_targeted_fetch", service: "jira" },
    { status: "not_configured" },
    { status: "not_configured", service: "jira" },
    { status: "rate_limited" },
  ])("returns 200 for the miss outcome %j — a miss is not a client error", async (outcome) => {
    const res = await dispatchWriteRoute(
      fetchReq(),
      fetchContext(async () => outcome),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(outcome);
  });

  it("passes the caller-supplied url through to fetchItem verbatim", async () => {
    const seenUrls: string[] = [];
    const capture = async (url: string): Promise<TargetedFetchOutcome> => {
      seenUrls.push(url);
      return { status: "indexed", itemId: "x" };
    };
    await dispatchWriteRoute(
      fetchReq({ url: "https://gitlab.com/o/r/-/merge_requests/1" }),
      fetchContext(capture),
    );
    expect(seenUrls).toEqual(["https://gitlab.com/o/r/-/merge_requests/1"]);
  });

  it("is 400 missing_url for a non-string url", async () => {
    const res = await dispatchWriteRoute(fetchReq({ url: 42 }), fetchContext(okIndexed));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "missing_url" });
  });

  it("is 400 missing_url when the body has no url field at all", async () => {
    const res = await dispatchWriteRoute(fetchReq({}), fetchContext(okIndexed));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "missing_url" });
  });

  it("is 401 for an unknown token, NOT 403", async () => {
    const res = await dispatchWriteRoute(
      fetchReq(undefined, "wrong-token"),
      fetchContext(okIndexed),
    );
    expect(res.status).toBe(401);
  });

  it("is 403 insufficient_scope for a resolve-only token — fetch is a distinct scope", async () => {
    const res = await dispatchWriteRoute(fetchReq(), fetchContext(okIndexed, ["resolve"]));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "insufficient_scope",
      required: "fetch",
      granted: ["resolve"],
    });
  });

  it("is 403 insufficient_scope for a legacy clip+briefs token", async () => {
    const res = await dispatchWriteRoute(fetchReq(), fetchContext(okIndexed, ["clip", "briefs"]));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "insufficient_scope", required: "fetch" });
  });

  it("is 500 with a distinguishable audit reason when fetchItem throws — I29 fail-closed", async () => {
    const throwing = async (): Promise<TargetedFetchOutcome> => {
      throw new Error("egress_ledger append failed");
    };
    const ctx = fetchContext(throwing);
    const res = await dispatchWriteRoute(fetchReq(), ctx);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal_error" });
    const rows = ctx.writeDb
      .query("SELECT action_json FROM audit_log ORDER BY id DESC LIMIT 1")
      .all() as Array<{ action_json: string }>;
    const parsed = JSON.parse(rows[0]?.action_json ?? "{}") as { reason: string };
    expect(parsed.reason).toBe("internal_error");
  });

  it("404s when the fetch seam is absent, naming the cause", async () => {
    // Built WITHOUT the key rather than with `fetch: undefined` — exactOptionalPropertyTypes makes
    // those different types, and the absent-key form is what production actually produces.
    const { fetch: _omitted, ...withoutFetch } = fetchContext(okIndexed);
    const res = await dispatchWriteRoute(fetchReq(), withoutFetch);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: "fetch_disabled",
      hint: "targeted fetch disabled — no fetch-on-miss surface is wired",
    });
  });

  it("405s every non-POST method rather than falling through", async () => {
    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      const req = new Request("http://127.0.0.1/v1/items/fetch", { method });
      const res = await dispatchWriteRoute(req, fetchContext(okIndexed));
      expect({ method, status: res.status }).toEqual({ method, status: 405 });
      expect(res.headers.get("Allow")).toBe("POST");
    }
  });

  it("413s a body over the 8 KiB control-plane cap — a URL is control-plane data, not an article", async () => {
    // A single URL is control-plane-sized: this route stays on MAX_BODY_BYTES_DEFAULT (8 KiB),
    // never the 1 MiB article cap `POST /v1/clips` / `POST /v1/briefs/{id}/sources` carry.
    const oversized = `https://github.com/o/r/pull/1?${"a".repeat(9 * 1024)}`;
    const res = await dispatchWriteRoute(fetchReq({ url: oversized }), fetchContext(okIndexed));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "payload_too_large" });
  });

  it("audits the missing_url refusal, not only auth failures", async () => {
    const ctx = fetchContext(okIndexed);
    await dispatchWriteRoute(fetchReq({}), ctx);
    const rows = ctx.writeDb
      .query("SELECT action_json FROM audit_log ORDER BY id DESC LIMIT 1")
      .all() as Array<{ action_json: string }>;
    const parsed = JSON.parse(rows[0]?.action_json ?? "{}") as {
      result_code: number;
      reason: string;
    };
    expect({ code: parsed.result_code, reason: parsed.reason }).toEqual({
      code: 400,
      reason: "missing_url",
    });
  });
});

describe("ROUTE_ITEMS_FETCH constant", () => {
  test("is the exact allowlisted route string", () => {
    expect(ROUTE_ITEMS_FETCH).toBe("POST /v1/items/fetch");
    expect(WRITE_ROUTE_ALLOWLIST).toContain(ROUTE_ITEMS_FETCH);
  });
});
