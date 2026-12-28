import { describe, expect, it, test } from "bun:test";
import type { McpServer } from "@nimbus-dev/sdk/mcp-server";
import {
  type AdapterDeps,
  AGENT_TOOLS_UNSUPPORTED_MESSAGE,
  agentToolsSupported,
  buildMcpServer,
  buildMcpServerForGateway,
  type ConnectionEnv,
  createDeps,
  GATEWAY_DOWN_MESSAGE,
  GatewayUnavailableError,
  INDEX_TOOL_SPECS,
  TOOL_SPECS,
} from "./adapter.ts";
import { captureStdio, fakeClient, recordingDeps, spec } from "./testing/adapter.test-helpers.ts";
import { connectUpstreamClient } from "./upstream-client.test-helpers.ts";

/** Ask a real MCP client, over an in-memory transport, what this server actually lists. */
async function listToolNames(server: McpServer): Promise<string[]> {
  const client = await connectUpstreamClient(server, "test");
  const listed = await client.listTools();
  await client.close();
  return listed.tools.map((t) => t.name).sort();
}

describe("buildMcpServer", () => {
  it("registers every tool of the table", async () => {
    const { deps } = recordingDeps({ result: [] });
    expect(await listToolNames(buildMcpServer(deps))).toEqual(TOOL_SPECS.map((s) => s.name).sort());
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
