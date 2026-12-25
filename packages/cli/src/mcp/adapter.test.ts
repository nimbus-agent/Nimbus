import { describe, expect, it, test } from "bun:test";
import type { McpServer } from "@nimbus-dev/sdk/mcp-server";
import {
  type AdapterDeps,
  AGENT_TOOLS_UNSUPPORTED_MESSAGE,
  agentToolsSupported,
  buildMcpServer,
  buildMcpServerForGateway,
  type ConnectionEnv,
  clampLimit,
  createDeps,
  GATEWAY_DOWN_MESSAGE,
  GatewayUnavailableError,
  INDEX_TOOL_SPECS,
  type IpcCallable,
  isDisconnectError,
  projectRankedItem,
  projectRankedItems,
  TOOL_SPECS,
} from "./adapter.ts";
import { supportsClose, supportsNotifications } from "./client-surface.ts";
import { gatewayDownMessage } from "./errors.ts";
import { connectUpstreamClient } from "./upstream-client.test-helpers.ts";

describe("clampLimit", () => {
  it("defaults to 20 when undefined", () => {
    expect(clampLimit(undefined)).toBe(20);
  });
  it("caps at 50", () => {
    expect(clampLimit(1000)).toBe(50);
  });
  it("floors at 1", () => {
    expect(clampLimit(0)).toBe(1);
  });
  it("passes a valid value through, floored", () => {
    expect(clampLimit(7.9)).toBe(7);
  });
  it("defaults on non-finite", () => {
    expect(clampLimit(Number.NaN)).toBe(20);
  });
  it("floors a negative value to 1", () => {
    expect(clampLimit(-5)).toBe(1);
  });
});

describe("projectRankedItem", () => {
  it("projects the index primary key as id, and agentAuthored from meta", () => {
    const out = projectRankedItem({
      name: "Why WAL",
      service: "nimbus",
      indexedType: "capture",
      indexPrimaryKey: "nimbus:cap_1",
      rawMeta: { agentAuthored: true, captureId: "cap_1" },
    });
    expect(out).toEqual({
      id: "nimbus:cap_1",
      name: "Why WAL",
      service: "nimbus",
      type: "capture",
      meta: { agentAuthored: true },
    });
  });

  it("keeps core fields and maps indexedType -> type", () => {
    const out = projectRankedItem({
      name: "Fix login bug",
      service: "github",
      itemType: "file",
      indexedType: "pr",
      url: "https://example/pr/1",
      score: 0.91,
      modifiedAt: 1_700_000_000_000,
    });
    expect(out).toEqual({
      name: "Fix login bug",
      service: "github",
      type: "pr",
      url: "https://example/pr/1",
      score: 0.91,
      modifiedAt: 1_700_000_000_000,
    });
  });

  it("drops the raw rawMeta blob but keeps the whitelisted slice as meta (real github PR keys)", () => {
    const out = projectRankedItem({
      name: "PR",
      service: "github",
      indexedType: "pr",
      score: 0.5,
      rawMeta: {
        state: "open",
        number: 42,
        user: "alice", // github stores the PR author under `user`, not `author`
        labels: ["bug", "p1"],
        merged: false,
        draft: false,
        secret_token: "should-not-leak",
        huge_blob: "x".repeat(10_000),
      },
    });
    expect(out["meta"]).toEqual({
      state: "open",
      number: 42,
      user: "alice",
      labels: ["bug", "p1"],
      merged: false,
      draft: false,
    });
    expect(JSON.stringify(out)).not.toContain("should-not-leak");
    expect(JSON.stringify(out)).not.toContain("huge_blob");
  });

  it("truncates an over-long whitelisted string value to META_STRING_MAX (200)", () => {
    const out = projectRankedItem({
      name: "incident",
      service: "pagerduty",
      indexedType: "incident",
      score: 0.5,
      rawMeta: { status: "y".repeat(500), severity: "high" },
    });
    const meta = out["meta"] as Record<string, unknown>;
    expect(meta["status"] as string).toHaveLength(200);
    expect(meta["severity"]).toBe("high");
  });

  it("falls back to canonicalUrl when url is absent and keeps semanticSnippet", () => {
    const out = projectRankedItem({
      name: "Doc",
      service: "drive",
      indexedType: "file",
      score: 0.3,
      canonicalUrl: "https://example/canon",
      semanticSnippet: "…matched text…",
    });
    expect(out["url"]).toBe("https://example/canon");
    expect(out["semanticSnippet"]).toBe("…matched text…");
  });

  it("omits meta when no whitelisted keys are present", () => {
    const out = projectRankedItem({
      name: "x",
      service: "s",
      indexedType: "file",
      score: 1,
      rawMeta: { mime_type: "text/plain" },
    });
    expect(out["meta"]).toBeUndefined();
  });

  it("truncates over-long strings inside a whitelisted array value (labels)", () => {
    const out = projectRankedItem({
      name: "PR",
      service: "github",
      indexedType: "pr",
      score: 0.5,
      rawMeta: { labels: ["bug", "z".repeat(500)] },
    });
    const meta = out["meta"] as Record<string, unknown>;
    const labels = meta["labels"] as string[];
    expect(labels[0]).toBe("bug");
    expect(labels[1]).toHaveLength(200);
  });

  it("drops null-valued whitelisted keys but keeps false/zero", () => {
    const out = projectRankedItem({
      name: "PR",
      service: "github",
      indexedType: "pr",
      score: 0.5,
      rawMeta: { state: null, merged: false, number: 0 },
    });
    expect(out["meta"]).toEqual({ merged: false, number: 0 });
  });
});

describe("projectRankedItems", () => {
  it("maps a valid array", () => {
    expect(
      projectRankedItems([{ name: "a", service: "s", indexedType: "pr", score: 1 }]),
    ).toHaveLength(1);
  });
  it("returns [] for undefined", () => {
    expect(projectRankedItems(undefined)).toEqual([]);
  });
  it("returns [] for a non-array object", () => {
    expect(projectRankedItems({})).toEqual([]);
  });
});

// Accepts a non-generic handler and adapts it to IpcCallable's generic `call<T>` signature.
// (A bare `async () => null` is not assignable to `<T>() => Promise<T>`, so wrap + cast here.)
function fakeClient(handler: (method: string, params?: unknown) => Promise<unknown>): IpcCallable {
  return {
    call: <T>(method: string, params?: unknown): Promise<T> =>
      handler(method, params) as Promise<T>,
    disconnect: async () => {},
  };
}

describe("isDisconnectError", () => {
  it("recognizes transport-dead messages", () => {
    expect(isDisconnectError(new Error("IPC client is not connected"))).toBe(true);
    expect(isDisconnectError(new Error("IPC connection closed"))).toBe(true);
    expect(isDisconnectError(new Error("IPC connection error"))).toBe(true);
  });
  it("ignores unrelated errors", () => {
    expect(isDisconnectError(new Error("Local index is not available"))).toBe(false);
    expect(isDisconnectError("nope")).toBe(false);
  });
});

describe("createDeps", () => {
  it("throws GatewayUnavailableError when no gateway state", async () => {
    const env: ConnectionEnv = {
      readState: async () => undefined,
      connect: async () => fakeClient(async () => null),
    };
    await expect(createDeps(env).getClient()).rejects.toBeInstanceOf(GatewayUnavailableError);
  });

  it("throws GatewayUnavailableError when connect fails", async () => {
    const env: ConnectionEnv = {
      readState: async () => ({ socketPath: "/tmp/x.sock" }),
      connect: async () => {
        throw new Error("ECONNREFUSED");
      },
    };
    await expect(createDeps(env).getClient()).rejects.toBeInstanceOf(GatewayUnavailableError);
  });

  it("caches the connected client across calls", async () => {
    let connects = 0;
    const env: ConnectionEnv = {
      readState: async () => ({ socketPath: "/tmp/x.sock" }),
      connect: async () => {
        connects += 1;
        return fakeClient(async () => "ok");
      },
    };
    const deps = createDeps(env);
    await deps.getClient();
    await deps.getClient();
    expect(connects).toBe(1);
  });

  it("reconnects after a dropped connection", async () => {
    let connects = 0;
    const env: ConnectionEnv = {
      readState: async () => ({ socketPath: "/tmp/x.sock" }),
      connect: async () => {
        connects += 1;
        return fakeClient(async () => {
          throw new Error("IPC connection closed");
        });
      },
    };
    const deps = createDeps(env);
    const c1 = await deps.getClient();
    await expect(c1.call("index.searchRanked", {})).rejects.toThrow("IPC connection closed");
    // The failed call invalidated the cache; the next getClient reconnects.
    await deps.getClient();
    expect(connects).toBe(2);
  });

  it("does NOT invalidate the cache on a non-disconnect application error", async () => {
    let connects = 0;
    const env: ConnectionEnv = {
      readState: async () => ({ socketPath: "/tmp/x.sock" }),
      connect: async () => {
        connects += 1;
        return fakeClient(async () => {
          throw new Error("Method not found");
        });
      },
    };
    const deps = createDeps(env);
    const c1 = await deps.getClient();
    await expect(c1.call("no.such.method", {})).rejects.toThrow("Method not found");
    const c2 = await deps.getClient();
    expect(connects).toBe(1);
    expect(c2).toBe(c1);
  });

  it("does not double-connect under concurrent getClient calls", async () => {
    let connects = 0;
    const env: ConnectionEnv = {
      readState: async () => ({ socketPath: "/tmp/x.sock" }),
      connect: async () => {
        connects += 1;
        await new Promise((r) => setTimeout(r, 10));
        return fakeClient(async () => "ok");
      },
    };
    const deps = createDeps(env);
    const [a, b] = await Promise.all([deps.getClient(), deps.getClient()]);
    expect(connects).toBe(1);
    expect(a).toBe(b);
  });
});

/**
 * Replaces `process.stderr.write` / `process.stdout.write` with recording stubs for the duration
 * of the callback, restoring the originals in a `finally` even if the callback throws. Chosen
 * over `mock.module` (which contaminates the combined `bun test packages/cli/src` run on CI
 * Linux) and over threading a writer through `ConnectionEnv`/`AdapterDeps` (neither has a seam for
 * one today, and the only caller of `session.declareKind` is this one block).
 */
async function captureStdio<T>(fn: () => Promise<T>): Promise<{
  result: T;
  stderr: string[];
  stdout: string[];
}> {
  const stderr: string[] = [];
  const stdout: string[] = [];
  const origErr = process.stderr.write;
  const origOut = process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    const result = await fn();
    return { result, stderr, stdout };
  } finally {
    process.stderr.write = origErr;
    process.stdout.write = origOut;
  }
}

describe("session.declareKind", () => {
  it("is called with exactly { kind: 'mcp' } before a healthy connection is handed off, and writes nothing to stdio", async () => {
    const calls: Array<{ method: string; params?: unknown }> = [];
    const env: ConnectionEnv = {
      readState: async () => ({ socketPath: "/tmp/x.sock" }),
      connect: async () =>
        fakeClient(async (method, params) => {
          calls.push({ method, params });
          return "ok";
        }),
    };
    const {
      result: client,
      stderr,
      stdout,
    } = await captureStdio(() => createDeps(env).getClient());
    // declareKind is the only call made so far — proof it happens strictly before getClient()
    // resolves and hands the client to any caller, not merely "at some point".
    expect(calls).toEqual([{ method: "session.declareKind", params: { kind: "mcp" } }]);
    expect(client).toBeDefined();
    expect(stderr).toEqual([]);
    expect(stdout).toEqual([]);
  });

  it("writes the exact upgrade warning to stderr (never stdout) when an older gateway rejects declareKind, and still caches a usable client", async () => {
    let connects = 0;
    const env: ConnectionEnv = {
      readState: async () => ({ socketPath: "/tmp/x.sock" }),
      connect: async () => {
        connects += 1;
        return fakeClient(async (method) => {
          if (method === "session.declareKind") {
            throw new Error("Method not found");
          }
          return "ok";
        });
      },
    };
    const deps = createDeps(env);
    const { result: client, stderr, stdout } = await captureStdio(() => deps.getClient());
    expect(stderr).toEqual([
      "nimbus-mcp: gateway does not support session.declareKind; agent briefs served over MCP would NOT appear in the egress ledger, so the agent tools are DISABLED on this connection. The read-only index tools still work. Upgrade the gateway.\n",
    ]);
    expect(stdout).toEqual([]);
    // Still usable: a subsequent real call on the returned client succeeds — the INDEX tools are
    // unaffected by the degraded mode.
    await expect(client.call("index.searchRanked", {})).resolves.toBe("ok");
    // And it was cached despite the warning — a second getClient() does not reconnect.
    await deps.getClient();
    expect(connects).toBe(1);
    // The machine-readable half of the same fact, which is what withdraws the agent tools. stderr
    // alone was the whole defect: an editor-spawned MCP server usually discards it.
    expect(deps.agentToolsDisabledReason?.()).toBe(AGENT_TOOLS_UNSUPPORTED_MESSAGE);
  });

  it("does not print the upgrade warning and does not re-cache when declareKind fails with a disconnect-class error", async () => {
    let connects = 0;
    const env: ConnectionEnv = {
      readState: async () => ({ socketPath: "/tmp/x.sock" }),
      connect: async () => {
        connects += 1;
        return fakeClient(async (method) => {
          if (method === "session.declareKind") {
            throw new Error("IPC connection closed");
          }
          return "ok";
        });
      },
    };
    const deps = createDeps(env);
    const { stderr, stdout } = await captureStdio(() => deps.getClient());
    // Distinguishing behaviour from the older-gateway case above: no misdiagnosed "upgrade the
    // gateway" warning for what is actually a dead transport.
    expect(stderr).toEqual([]);
    expect(stdout).toEqual([]);
    expect(connects).toBe(1);
    // Not re-cached: the next getClient() reconnects rather than reusing the known-dead client.
    await deps.getClient();
    expect(connects).toBe(2);
    // And NOT degraded: a disconnect-class failure is a dead transport, not an old gateway, so the
    // agent tools stay registered and stay reachable. Collapsing the two would report "upgrade the
    // gateway" at every transient drop.
    expect(deps.agentToolsDisabledReason?.()).toBeUndefined();
  });
});

type RecordedCall = { method: string; params?: unknown };

function recordingDeps(opts: { result?: unknown; fail?: "down" | "drop" }): {
  deps: AdapterDeps;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const client: IpcCallable = {
    async call<T>(method: string, params?: unknown): Promise<T> {
      calls.push({ method, params });
      if (opts.fail === "drop") {
        throw new Error("IPC connection closed");
      }
      return opts.result as T;
    },
    disconnect: async () => {},
  };
  const deps: AdapterDeps = {
    getClient: async () => {
      if (opts.fail === "down") {
        throw new GatewayUnavailableError();
      }
      return client;
    },
  };
  return { deps, calls };
}

function spec(name: string) {
  const s = TOOL_SPECS.find((t) => t.name === name);
  if (s === undefined) {
    throw new Error(`no tool spec ${name}`);
  }
  return s;
}

describe("TOOL_SPECS", () => {
  it("exposes exactly the twenty-two read-only tools", () => {
    expect(TOOL_SPECS.map((t) => t.name).sort((a, b) => a.localeCompare(b))).toEqual(
      [
        "assessImpact",
        "checkResourceUsage",
        "explainWhy",
        "findConflicts",
        "findDecisions",
        "findDeploymentsWithoutIncident",
        "findExpert",
        "findOwners",
        "findPeopleWithoutReviews",
        "findPrsNotTouching",
        "getCatchup",
        "getConnectorStatus",
        "getDoraMetrics",
        "getGlossary",
        "getPeerContext",
        "getRecentDeployments",
        "getRecentIncidents",
        "getRecentPullRequests",
        "getServiceExcellence",
        "getTeamHuddle",
        "peekWhy",
        "searchIndex",
      ].sort((a, b) => a.localeCompare(b)),
    );
  });

  it("searchIndex maps to index.searchRanked with clamped limit and contextChunks 0", async () => {
    const { deps, calls } = recordingDeps({
      result: [{ name: "n", service: "github", indexedType: "pr", score: 1 }],
    });
    const res = await spec("searchIndex").run(deps, {
      query: "login bug",
      service: "github",
      limit: 1000,
    });
    expect(calls[0]).toEqual({
      method: "index.searchRanked",
      params: {
        name: "login bug",
        limit: 50,
        semantic: true,
        contextChunks: 0,
        envelope: true,
        service: "github",
      },
    });
    expect(res.isError).toBeUndefined();
    expect(res.content[0]?.text).toContain('"type": "pr"');
    // Nothing to disclose on a bare-array (pre-envelope) answer, so no extra block.
    expect(res.content).toHaveLength(1);
  });

  it("searchIndex adds the gateway's retrieval notes as a separate block, rows unchanged", async () => {
    const { deps } = recordingDeps({
      result: {
        items: [{ name: "n", service: "github", indexedType: "pr", score: 1 }],
        retrieval: { vectorRanked: false, reason: "warming", partial: null, backfill: null },
        notes: [
          "semantic ranking unavailable (the embedding model is still loading) — keyword-only results",
        ],
      },
    });
    const res = await spec("searchIndex").run(deps, { query: "login bug" });
    expect(res.content[0]?.text).toContain('"type": "pr"');
    expect(JSON.parse(res.content[0]?.text ?? "") as unknown).toHaveLength(1);
    expect(res.content[1]?.text).toBe(
      "note: semantic ranking unavailable (the embedding model is still loading) — keyword-only results",
    );
  });

  it("getRecentPullRequests browses itemType pr by recency", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("getRecentPullRequests").run(deps, {});
    expect(calls[0]).toEqual({
      method: "index.searchRanked",
      params: {
        name: "",
        limit: 20,
        semantic: false,
        contextChunks: 0,
        envelope: true,
        itemType: "pr",
      },
    });
  });

  it("getRecentIncidents and getRecentDeployments pin their itemType", async () => {
    const inc = recordingDeps({ result: [] });
    await spec("getRecentIncidents").run(inc.deps, { service: "pagerduty" });
    expect(inc.calls[0]?.params).toMatchObject({ itemType: "incident", service: "pagerduty" });

    const dep = recordingDeps({ result: [] });
    await spec("getRecentDeployments").run(dep.deps, {});
    expect(dep.calls[0]?.params).toMatchObject({ itemType: "deployment" });
  });

  it("getConnectorStatus calls connector.listStatus and passes the result through", async () => {
    const { deps, calls } = recordingDeps({ result: [{ service: "github", health: "healthy" }] });
    const res = await spec("getConnectorStatus").run(deps, {});
    expect(calls[0]?.method).toBe("connector.listStatus");
    expect(res.content[0]?.text).toContain("healthy");
  });

  it("getConnectorStatus leaves out a connector nobody set up", async () => {
    const { deps } = recordingDeps({
      result: [
        { serviceId: "github", status: "ok", healthState: "healthy" },
        { serviceId: "slack", status: "ok", healthState: "not_configured" },
      ],
    });
    const res = await spec("getConnectorStatus").run(deps, {});
    expect(JSON.parse(res.content[0]?.text ?? "")).toEqual([
      { serviceId: "github", status: "ok", healthState: "healthy" },
    ]);
  });

  it("getDoraMetrics calls metrics.dora with service and since", async () => {
    const { deps, calls } = recordingDeps({ result: { deploymentFrequency: null } });
    await spec("getDoraMetrics").run(deps, { service: "payments", since: "30d" });
    expect(calls[0]).toEqual({
      method: "metrics.dora",
      params: { service: "payments", since: "30d" },
    });
  });

  it("returns an isError result with guidance when the Gateway is down", async () => {
    const { deps } = recordingDeps({ fail: "down" });
    const res = await spec("searchIndex").run(deps, { query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("nimbus start");
  });

  it("returns an isError result (not a throw) on a dropped connection", async () => {
    const { deps } = recordingDeps({ result: [], fail: "drop" });
    const res = await spec("searchIndex").run(deps, { query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("nimbus start");
  });
});

describe("buildMcpServer", () => {
  it("registers all twenty-two tools without throwing", () => {
    const { deps } = recordingDeps({ result: [] });
    const server = buildMcpServer(deps);
    expect(server).toBeDefined();
  });
});

/**
 * Owner decision: on a gateway that rejects `session.declareKind` as an unsupported method, the
 * twelve agent-classified tools are withdrawn and the nine read-only index tools are kept. The
 * previous behaviour — warn on stderr, serve the briefs anyway — handed the operator unrecorded
 * briefs while `nimbus prove` reported a clean scope, and editor-spawned MCP servers usually
 * discard stderr, so nothing said otherwise.
 */
describe("degraded mode on a gateway without session.declareKind", () => {
  /** A `ConnectionEnv` whose gateway fails `declareKind` with the given error. */
  function envRejectingDeclareKind(err: Error): ConnectionEnv {
    return {
      readState: async () => ({ socketPath: "/tmp/x.sock" }),
      connect: async () =>
        fakeClient(async (method) => {
          if (method === "session.declareKind") {
            throw err;
          }
          return "ok";
        }),
    };
  }

  /** Ask a real MCP client, over an in-memory transport, what this server actually lists. */
  async function listToolNames(server: McpServer): Promise<string[]> {
    const client = await connectUpstreamClient(server, "test");
    const listed = await client.listTools();
    await client.close();
    return listed.tools.map((t) => t.name).sort();
  }

  it("lists exactly the nine read-only index tools, and no agent tool", async () => {
    const deps = createDeps(envRejectingDeclareKind(new Error("Method not found")));
    await captureStdio(() => deps.getClient());
    expect(await agentToolsSupported(deps)).toBe(false);

    const names = await listToolNames(buildMcpServer(deps, false));
    expect(names).toEqual(
      [
        "findDeploymentsWithoutIncident",
        "findPeopleWithoutReviews",
        "findPrsNotTouching",
        "getConnectorStatus",
        "getDoraMetrics",
        "getRecentDeployments",
        "getRecentIncidents",
        "getRecentPullRequests",
        "searchIndex",
      ].sort(),
    );
    // Derived, not retyped: the withheld set is exactly TOOL_SPECS minus INDEX_TOOL_SPECS, and it
    // includes peekWhy — synchronous, but still `agents.whyPeek` and still ledgered gateway-side.
    const withheld = TOOL_SPECS.filter((s) => !names.includes(s.name)).map((s) => s.name);
    expect(withheld).toHaveLength(13);
    expect(withheld).toContain("peekWhy");
    expect(withheld).toContain("explainWhy");
    expect(INDEX_TOOL_SPECS.map((s) => s.name).sort()).toEqual(names);
  });

  it("an agent tool reached anyway returns an actionable error naming the cause and the fix", async () => {
    // Reachable in production when the gateway was healthy at spawn time and an older one answered
    // a later reconnect — registration alone cannot cover that, so the run path checks too.
    const deps = createDeps(envRejectingDeclareKind(new Error("Method not found")));
    await captureStdio(() => deps.getClient());

    for (const name of ["peekWhy", "explainWhy", "getCatchup"]) {
      const spec = TOOL_SPECS.find((s) => s.name === name);
      const got = await spec?.run(deps, { ref: "src/a.ts", sinceMs: 1 });
      expect({ name, isError: got?.isError }).toEqual({ name, isError: true });
      expect(got?.content[0]?.text).toBe(AGENT_TOOLS_UNSUPPORTED_MESSAGE);
    }
  });

  it("says what is wrong and what to do about it — not merely that something failed", () => {
    expect(AGENT_TOOLS_UNSUPPORTED_MESSAGE).toContain("session.declareKind");
    expect(AGENT_TOOLS_UNSUPPORTED_MESSAGE).toContain("egress ledger");
    // Pinned to the exact fix clause, not a loose "upgrade the Nimbus gateway" substring: the
    // loose form passed while the clause told the operator to run `nimbus restart`, which is not a
    // Nimbus command. Every `nimbus <cmd>` in the string is checked against the registry in
    // `tool-runtime.test.ts`; this assertion pins the sentence around them.
    expect(AGENT_TOOLS_UNSUPPORTED_MESSAGE).toContain(
      "upgrade the Nimbus gateway (`nimbus update`), then restart this MCP client",
    );
    expect(AGENT_TOOLS_UNSUPPORTED_MESSAGE).not.toContain("nimbus restart");
  });

  it("the SHIPPED composition — probe then build — serves only the index tools", async () => {
    // The probe and the build were only ever exercised separately, so hard-coding `true` at the
    // composition would have kept every other test in this block green while withdrawing nothing.
    // This drives `buildMcpServerForGateway` from a raw deps object: it opens the connection,
    // fails `declareKind`, and must decide registration off that outcome by itself.
    const deps = createDeps(envRejectingDeclareKind(new Error("Method not found")));
    const server = await captureStdio(() => buildMcpServerForGateway(deps));
    expect(await listToolNames(server.result)).toEqual(INDEX_TOOL_SPECS.map((s) => s.name).sort());
  });

  it("the SHIPPED composition serves everything against a healthy gateway", async () => {
    const deps = createDeps({
      readState: async () => ({ socketPath: "/tmp/x.sock" }),
      connect: async () => fakeClient(async () => "ok"),
    });
    const names = await listToolNames(await buildMcpServerForGateway(deps));
    expect(names).toHaveLength(TOOL_SPECS.length);
    expect(names).toContain("explainWhy");
  });

  it("a DISCONNECT-class declareKind failure is not degraded mode — all twenty-two tools stay", async () => {
    // The distinction shipped earlier on this branch: a dead transport must not be reported as an
    // old gateway. It keeps its behaviour exactly, including full tool registration.
    const deps = createDeps(envRejectingDeclareKind(new Error("IPC connection closed")));
    const { stderr } = await captureStdio(() => deps.getClient());
    expect(stderr).toEqual([]);
    expect(deps.agentToolsDisabledReason?.()).toBeUndefined();
    expect(await agentToolsSupported(deps)).toBe(true);
    expect(await listToolNames(buildMcpServer(deps, true))).toHaveLength(TOOL_SPECS.length);
  });

  it("a gateway that is merely DOWN keeps its tools — not running is not out of date", async () => {
    const deps: AdapterDeps = {
      getClient: (): Promise<never> => Promise.reject(new GatewayUnavailableError()),
    };
    expect(await agentToolsSupported(deps)).toBe(true);
    const got = await TOOL_SPECS.find((s) => s.name === "explainWhy")?.run(deps, {
      ref: "src/a.ts",
    });
    expect(got?.content[0]?.text).toBe(GATEWAY_DOWN_MESSAGE);
  });

  it("a healthy gateway is never degraded", async () => {
    const deps = createDeps({
      readState: async () => ({ socketPath: "/tmp/x.sock" }),
      connect: async () => fakeClient(async () => "ok"),
    });
    await deps.getClient();
    expect(deps.agentToolsDisabledReason?.()).toBeUndefined();
    expect(await agentToolsSupported(deps)).toBe(true);
  });
});

// ---- Additional branch coverage ----

describe("clampLimit — Infinity arm", () => {
  it("defaults to 20 for positive Infinity (non-finite number, not NaN)", () => {
    // Number.POSITIVE_INFINITY is a real non-finite NUMBER, hitting the isFinite=false arm
    // (NaN also hits it, but this explicitly exercises the Infinity path)
    expect(Number.isFinite(Number.POSITIVE_INFINITY)).toBe(false);
    expect(clampLimit(Number.POSITIVE_INFINITY)).toBe(20);
  });

  it("defaults to 20 for negative Infinity", () => {
    expect(clampLimit(Number.NEGATIVE_INFINITY)).toBe(20);
  });
});

describe("projectRankedItem — missing/wrong field branches", () => {
  it("returns empty object for a non-object input (null passthrough via asRecord)", () => {
    // asRecord(null) -> {} so all field checks produce undefined -> nothing set
    const out = projectRankedItem(null);
    expect(out).toEqual({});
  });

  it("returns empty object for a primitive input", () => {
    const out = projectRankedItem("just a string");
    expect(out).toEqual({});
  });

  it("falls back to itemType when indexedType is absent", () => {
    // indexedType missing -> falls to r["itemType"] branch
    const out = projectRankedItem({ name: "x", itemType: "file", score: 0.5 });
    expect(out["type"]).toBe("file");
  });

  it("omits type entirely when neither indexedType nor itemType is a string", () => {
    const out = projectRankedItem({ name: "x", score: 0.5 });
    expect(out["type"]).toBeUndefined();
  });

  it("omits url when neither url nor canonicalUrl is a string", () => {
    const out = projectRankedItem({ name: "x", score: 0.5 });
    expect(out["url"]).toBeUndefined();
  });

  it.each(["score", "modifiedAt", "semanticSnippet"])("omits %s when absent", (field) => {
    const out = projectRankedItem({ name: "x" });
    expect(out[field]).toBeUndefined();
  });

  it("omits meta when rawMeta is null", () => {
    const out = projectRankedItem({ name: "x", rawMeta: null });
    expect(out["meta"]).toBeUndefined();
  });

  it("omits meta when rawMeta is a string (not an object)", () => {
    const out = projectRankedItem({ name: "x", rawMeta: "nope" });
    expect(out["meta"]).toBeUndefined();
  });

  it("omits meta when rawMeta is a number (not an object)", () => {
    const out = projectRankedItem({ name: "x", rawMeta: 42 });
    expect(out["meta"]).toBeUndefined();
  });

  it("passes through non-string, non-array meta values unchanged (numbers, booleans)", () => {
    // clampMetaValue: neither string nor Array -> return v as-is
    const out = projectRankedItem({
      name: "x",
      rawMeta: { number: 99, merged: true, priority: 5 },
    });
    const meta = out["meta"] as Record<string, unknown>;
    expect(meta["number"]).toBe(99);
    expect(meta["merged"]).toBe(true);
    expect(meta["priority"]).toBe(5);
  });
});

describe("runTool error branches", () => {
  it("returns isError with 'Nimbus: ...' when getClient throws a non-GatewayUnavailableError Error", async () => {
    const deps: AdapterDeps = {
      getClient: async () => {
        throw new Error("some internal failure");
      },
    };
    // Use the searchIndex tool's run which calls runTool internally
    const res = await spec("searchIndex").run(deps, { query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toBe("Nimbus: some internal failure");
  });

  it("returns isError with String(e) when getClient throws a non-Error value", async () => {
    const deps: AdapterDeps = {
      getClient: async () => {
        throw "raw string error";
      },
    };
    const res = await spec("searchIndex").run(deps, { query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toBe("Nimbus: raw string error");
  });

  it("returns isError with 'Nimbus: ...' when fn throws a non-disconnect Error", async () => {
    const client = fakeClient(async () => {
      throw new Error("Method not found");
    });
    const deps: AdapterDeps = { getClient: async () => client };
    const res = await spec("getConnectorStatus").run(deps, {});
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toBe("Nimbus: Method not found");
  });

  it("returns isError with String(e) when fn throws a non-Error, non-disconnect value", async () => {
    const client = fakeClient(async () => {
      throw 12345;
    });
    const deps: AdapterDeps = { getClient: async () => client };
    const res = await spec("getConnectorStatus").run(deps, {});
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toBe("Nimbus: 12345");
  });
});

describe("TOOL_SPECS — additional branch arms", () => {
  it("searchIndex treats semantic=false as false (not truthy default)", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("searchIndex").run(deps, { query: "test", semantic: false });
    // semantic: optBool(args, "semantic") !== false => false !== false => false
    expect(calls[0]?.params).toMatchObject({ semantic: false });
  });

  it("searchIndex defaults semantic to true when semantic is absent", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("searchIndex").run(deps, { query: "test" });
    // undefined !== false => true
    expect(calls[0]?.params).toMatchObject({ semantic: true });
  });

  it("searchIndex uses empty string when query is not a string", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    // optString(args, "query") returns undefined -> ?? ""
    await spec("searchIndex").run(deps, { query: 42 });
    expect(calls[0]?.params).toMatchObject({ name: "" });
  });

  it("searchIndex omits itemType from params when not provided", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("searchIndex").run(deps, { query: "x" });
    const params = calls[0]?.params as Record<string, unknown>;
    expect(params).not.toHaveProperty("itemType");
  });

  it("searchIndex includes itemType in params when provided", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("searchIndex").run(deps, { query: "x", itemType: "pr" });
    const params = calls[0]?.params as Record<string, unknown>;
    expect(params["itemType"]).toBe("pr");
  });

  it("searchIndex omits service from params when not provided", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("searchIndex").run(deps, { query: "x" });
    const params = calls[0]?.params as Record<string, unknown>;
    expect(params).not.toHaveProperty("service");
  });

  it("getRecentPullRequests omits service when not provided", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("getRecentPullRequests").run(deps, {});
    const params = calls[0]?.params as Record<string, unknown>;
    expect(params).not.toHaveProperty("service");
  });

  it("getRecentPullRequests includes service when provided", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("getRecentPullRequests").run(deps, { service: "github" });
    const params = calls[0]?.params as Record<string, unknown>;
    expect(params["service"]).toBe("github");
  });

  it("getDoraMetrics omits 'since' from params when not provided", async () => {
    const { deps, calls } = recordingDeps({ result: { deploymentFrequency: null } });
    await spec("getDoraMetrics").run(deps, { service: "payments" });
    const params = calls[0]?.params as Record<string, unknown>;
    expect(params).not.toHaveProperty("since");
    expect(params["service"]).toBe("payments");
  });

  it("getDoraMetrics falls back to empty string service when service is missing", async () => {
    const { deps, calls } = recordingDeps({ result: {} });
    // optString(args, "service") returns undefined -> ?? ""
    await spec("getDoraMetrics").run(deps, {});
    const params = calls[0]?.params as Record<string, unknown>;
    expect(params["service"]).toBe("");
  });
});

test("peekWhy is registered and calls agents.whyPeek", async () => {
  const calls: Array<{ method: string; params: unknown }> = [];
  const deps = {
    getClient: async () => ({
      call: async <T>(method: string, params?: unknown): Promise<T> => {
        calls.push({ method, params });
        return { summary: "because of PR #412" } as T;
      },
      disconnect: async (): Promise<void> => {},
    }),
  };
  const spec = TOOL_SPECS.find((s) => s.name === "peekWhy");
  expect(spec).toBeDefined();
  const out = await spec?.run(deps, { ref: "src/a.ts" });
  expect(calls[0]?.method).toBe("agents.whyPeek");
  expect(calls[0]?.params).toEqual({ ref: "src/a.ts" });
  expect(out?.isError).toBeUndefined();
  expect(out?.content[0]?.text).toContain("because of PR #412");
});

test("peekWhy reports a stopped gateway without throwing", async () => {
  const deps = {
    getClient: (): Promise<never> => Promise.reject(new GatewayUnavailableError()),
  };
  const spec = TOOL_SPECS.find((s) => s.name === "peekWhy");
  const out = await spec?.run(deps, { fileOrPrUrl: "src/a.ts" });
  expect(out?.isError).toBe(true);
  expect(out?.content[0]?.text).toBe(GATEWAY_DOWN_MESSAGE);
});

test("peekWhy sends `ref` — the key agents.whyPeek's validator actually reads", () => {
  // `requireWhyParams` reads `ref`; a `fileOrPrUrl` here is rejected -32602 on every real call.
  expect(Object.keys(spec("peekWhy").schema)).toEqual(["ref"]);
});

test("the registered tool set is the nine index tools plus peekWhy plus twelve agents", () => {
  expect(TOOL_SPECS).toHaveLength(22);
  const names = new Set(TOOL_SPECS.map((s) => s.name));
  expect(names.has("searchIndex")).toBe(true);
  expect(names.has("peekWhy")).toBe(true);
  expect(names.has("findPrsNotTouching")).toBe(true);
  expect(names.has("findDeploymentsWithoutIncident")).toBe(true);
  expect(names.has("findPeopleWithoutReviews")).toBe(true);
  expect(names.has("runPreflight")).toBe(false);
});

test("findPrsNotTouching forwards notTouching and pins the pr type", async () => {
  const { deps, calls } = recordingDeps({
    result: {
      items: [],
      meta: { limit: 50, total: 0 },
      gaps: { excludedNoCoverage: 0, excludedTruncated: 0 },
    },
  });
  const out = await spec("findPrsNotTouching").run(deps, {
    pathGlob: "tests/**",
    service: "github",
  });
  expect(calls[0]?.method).toBe("index.queryItems");
  expect(calls[0]?.params).toMatchObject({
    services: ["github"],
    types: ["pr"],
    notTouching: "tests/**",
  });
  expect(out.isError).toBeUndefined();
});

test("findPrsNotTouching omits services when service is not supplied", async () => {
  const { deps, calls } = recordingDeps({
    result: {
      items: [],
      meta: { limit: 50, total: 0 },
      gaps: { excludedNoCoverage: 0, excludedTruncated: 0 },
    },
  });
  await spec("findPrsNotTouching").run(deps, { pathGlob: "tests/**" });
  const params = calls[0]?.params as Record<string, unknown>;
  expect("services" in params).toBe(false);
});

test("findPrsNotTouching returns a refusal document intact to the MCP caller", async () => {
  const { deps } = recordingDeps({
    result: {
      status: "refused",
      reason: "missing_substrate",
      message: "no PR file-coverage data is indexed",
      remediation: "sync a connector",
    },
  });
  const out = await spec("findPrsNotTouching").run(deps, { pathGlob: "tests/**" });
  const text = out.content[0]?.text ?? "";
  expect(text).toContain("missing_substrate");
  expect(text).toContain("sync a connector");
});

test("findDeploymentsWithoutIncident forwards noDownstreamIncident and pins the deployment type", async () => {
  const { deps, calls } = recordingDeps({
    result: { items: [], meta: { limit: 50, total: 0 }, gaps: { excludedNoGraphEntity: 0 } },
  });
  await spec("findDeploymentsWithoutIncident").run(deps, { service: "circleci" });
  expect(calls[0]?.method).toBe("index.queryItems");
  expect(calls[0]?.params).toMatchObject({
    services: ["circleci"],
    types: ["deployment"],
    noDownstreamIncident: true,
  });
});

test("findDeploymentsWithoutIncident returns a refusal document intact to the MCP caller", async () => {
  const { deps } = recordingDeps({
    result: {
      status: "refused",
      reason: "missing_substrate",
      message: "no deployment-to-incident correlation is indexed",
      remediation: "sync a connector",
    },
  });
  const out = await spec("findDeploymentsWithoutIncident").run(deps, {});
  const text = out.content[0]?.text ?? "";
  expect(text).toContain("missing_substrate");
  expect(text).toContain("sync a connector");
});

test("findPeopleWithoutReviews forwards notReviewed and converts sinceDays to sinceMs at the boundary", async () => {
  const { deps, calls } = recordingDeps({
    result: { people: [], gaps: { excludedNoGraphEntity: 0 } },
  });
  const before = Date.now();
  await spec("findPeopleWithoutReviews").run(deps, { sinceDays: 7 });
  const after = Date.now();
  expect(calls[0]?.method).toBe("people.list");
  const params = calls[0]?.params as Record<string, unknown>;
  expect(params["notReviewed"]).toBe(true);
  const sinceMs = params["sinceMs"] as number;
  expect(sinceMs).toBeGreaterThanOrEqual(before - 7 * 86_400_000);
  expect(sinceMs).toBeLessThanOrEqual(after - 7 * 86_400_000);
  expect("service" in params).toBe(false);
});

test("findPeopleWithoutReviews omits sinceMs when sinceDays is not supplied", async () => {
  const { deps, calls } = recordingDeps({
    result: { people: [], gaps: { excludedNoGraphEntity: 0 } },
  });
  await spec("findPeopleWithoutReviews").run(deps, {});
  const params = calls[0]?.params as Record<string, unknown>;
  expect("sinceMs" in params).toBe(false);
});

test("findPeopleWithoutReviews returns a refusal document naming the time window remediation", async () => {
  const { deps } = recordingDeps({
    result: {
      status: "refused",
      reason: "missing_substrate",
      message: "no review activity is indexed for the window",
      remediation: "widen the time window",
    },
  });
  const out = await spec("findPeopleWithoutReviews").run(deps, { sinceDays: 1 });
  const text = out.content[0]?.text ?? "";
  expect(text).toContain("missing_substrate");
  expect(text).toContain("widen the time window");
});

/** Drain every pending microtask, so a lazily-opened connection is fully established. */
function flush(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

test("a disconnect on one call fails briefs in flight on the same connection", async () => {
  let failNext = false;
  const raw = {
    onNotification(_m: string, _h: (p: unknown) => void): void {},
    async call<T>(method: string): Promise<T> {
      if (failNext && method === "connector.listStatus") {
        throw new Error("IPC connection closed");
      }
      return { sessionId: "s1" } as T;
    },
    async disconnect(): Promise<void> {},
  };
  const deps = createDeps({
    readState: async () => ({ socketPath: "/tmp/sock" }),
    connect: async () => raw,
  });

  const inFlight = spec("explainWhy").run(deps, { ref: "x" });
  await flush();

  // A second, failing call on the same connection trips the disconnect branch.
  failNext = true;
  await spec("getConnectorStatus").run(deps, {});

  // Resolves well inside the 60 s timeout, because failAll found the WRAPPER in the WeakMap.
  // Keyed on `raw` instead, this does not fail an assertion — it hangs out the agent timeout and
  // trips the 5 s budget below. That budget IS the assertion.
  const out = await inFlight;
  expect(out.isError).toBe(true);
  expect(out.content[0]?.text).toBe(GATEWAY_DOWN_MESSAGE);
}, 5000);

test("an unexpected transport close fails a solitary brief in flight", async () => {
  let fireClose: ((err: Error) => void) | undefined;
  const raw = {
    onNotification(_m: string, _h: (p: unknown) => void): void {},
    offNotification(_m: string, _h: (p: unknown) => void): void {},
    onClose(h: (err: Error) => void): void {
      fireClose = h;
    },
    offClose(_h: (err: Error) => void): void {},
    async call<T>(): Promise<T> {
      return { sessionId: "s1" } as T;
    },
    async disconnect(): Promise<void> {},
  };
  const deps = createDeps({
    readState: async () => ({ socketPath: "/tmp/sock" }),
    connect: async () => raw,
  });

  const inFlight = spec("explainWhy").run(deps, { ref: "x" });
  await flush();

  // No second call is made — the connection simply dies. Only onClose can observe this.
  expect(fireClose).toBeDefined();
  fireClose?.(new Error("IPC connection closed"));

  const out = await inFlight;
  expect(out.isError).toBe(true);
  // Asserted exactly, not just `isError`: this message is what proves the brief was rejected by
  // the disconnect path rather than by an incapable-transport report, so it is also what pins the
  // wrapper's `onNotification` forwarding. Concentrating that in one test would be fragile.
  expect(out.content[0]?.text).toBe(GATEWAY_DOWN_MESSAGE);
}, 5000);

test("demo: an unexpected transport close names the demo gateway, not the real one", async () => {
  let fireClose: ((err: Error) => void) | undefined;
  const raw = {
    onNotification(_m: string, _h: (p: unknown) => void): void {},
    offNotification(_m: string, _h: (p: unknown) => void): void {},
    onClose(h: (err: Error) => void): void {
      fireClose = h;
    },
    offClose(_h: (err: Error) => void): void {},
    async call<T>(): Promise<T> {
      return { sessionId: "s1" } as T;
    },
    async disconnect(): Promise<void> {},
  };
  // `demo: true` is the ONLY difference from the non-demo case above — everything else
  // (createDeps's shape, the disconnect trigger) is identical, which is what isolates the fix to
  // the `deps.demo` plumbing rather than some other behavioural drift.
  const deps = createDeps({
    readState: async () => ({ socketPath: "/tmp/sock" }),
    connect: async () => raw,
    demo: true,
  });

  const inFlight = spec("explainWhy").run(deps, { ref: "x" });
  await flush();

  expect(fireClose).toBeDefined();
  fireClose?.(new Error("IPC connection closed"));

  const out = await inFlight;
  expect(out.isError).toBe(true);
  expect(out.content[0]?.text).toBe(gatewayDownMessage(true));
  expect(out.content[0]?.text).not.toBe(GATEWAY_DOWN_MESSAGE);
}, 5000);

test("a connection with no onClose still connects (guard's false arm)", async () => {
  const raw: IpcCallable = {
    async call<T>(): Promise<T> {
      return {} as T;
    },
    async disconnect(): Promise<void> {},
  };
  const deps = createDeps({
    readState: async () => ({ socketPath: "/tmp/sock" }),
    connect: async () => raw,
  });
  await expect(deps.getClient()).resolves.toBeDefined();
});

test("the client getClient hands out carries every capability the raw client has", async () => {
  // Asserted as a property rather than inferred from an error string. The wrapper is the only
  // object consumers ever see, so a capability that does not cross it does not exist as far as
  // they are concerned — which is exactly how all ten agent tools once reported a healthy
  // connection as incapable of delivering briefs.
  const seen: string[] = [];
  const raw = {
    onNotification(m: string, _h: (p: unknown) => void): void {
      seen.push(`on:${m}`);
    },
    offNotification(m: string, _h: (p: unknown) => void): void {
      seen.push(`off:${m}`);
    },
    onClose(_h: (err: Error) => void): void {
      seen.push("onClose");
    },
    offClose(_h: (err: Error) => void): void {
      seen.push("offClose");
    },
    async call<T>(): Promise<T> {
      return {} as T;
    },
    async disconnect(): Promise<void> {},
  };
  const client = await createDeps({
    readState: async () => ({ socketPath: "/tmp/sock" }),
    connect: async () => raw,
  }).getClient();

  expect(supportsNotifications(client)).toBe(true);
  expect(supportsClose(client)).toBe(true);

  // openConnection binds its own close handler on `raw` during connect; drop that so what follows
  // measures only the wrapper's forwarding.
  expect(seen).toEqual(["onClose"]);
  seen.length = 0;

  // …and each forwarded member actually reaches the raw client, rather than being a present-but-
  // inert stub that would satisfy the guards and drop every registration on the floor.
  const noop = (): void => {};
  if (supportsNotifications(client)) {
    client.onNotification("why.briefReady", noop);
    client.offNotification?.("why.briefReady", noop);
  }
  if (supportsClose(client)) {
    client.onClose(noop);
    client.offClose(noop);
  }
  expect(seen).toEqual(["on:why.briefReady", "off:why.briefReady", "onClose", "offClose"]);
});

test("a raw client with no handler methods still yields a usable client", async () => {
  const raw: IpcCallable = {
    async call<T>(): Promise<T> {
      return {} as T;
    },
    async disconnect(): Promise<void> {},
  };
  const client = await createDeps({
    readState: async () => ({ socketPath: "/tmp/sock" }),
    connect: async () => raw,
  }).getClient();
  expect(supportsNotifications(client)).toBe(false);
  expect(supportsClose(client)).toBe(false);
  await expect(client.call("gateway.ping")).resolves.toBeDefined();
});

test("a notification-capable client without offNotification does not gain a stub", async () => {
  // Forwarding an inert `offNotification` would advertise a capability the transport lacks — the
  // same lie as omitting one it has, in the other direction.
  const raw = {
    onNotification(_m: string, _h: (p: unknown) => void): void {},
    async call<T>(): Promise<T> {
      return {} as T;
    },
    async disconnect(): Promise<void> {},
  };
  const client = await createDeps({
    readState: async () => ({ socketPath: "/tmp/sock" }),
    connect: async () => raw,
  }).getClient();
  expect(supportsNotifications(client)).toBe(true);
  expect("offNotification" in client).toBe(false);
});
