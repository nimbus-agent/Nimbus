import { expect, test } from "bun:test";
import { failBriefsForClient } from "../lib/agent-brief-request.ts";
import { briefClient, specFor } from "./agent-tools.test-helpers.ts";
import { AGENT_TOOL_SPECS, agentTimeoutMs } from "./agent-tools.ts";
import type { IpcCallable } from "./client-surface.ts";
import { GatewayUnavailableError } from "./errors.ts";

test("the brief timeout defaults to 60s and honours NIMBUS_MCP_TIMEOUT_MS", () => {
  expect(agentTimeoutMs({})).toBe(60_000);
  expect(agentTimeoutMs({ NIMBUS_MCP_TIMEOUT_MS: "15000" })).toBe(15_000);
  expect(agentTimeoutMs({ NIMBUS_MCP_TIMEOUT_MS: "not-a-number" })).toBe(60_000);
  expect(agentTimeoutMs({ NIMBUS_MCP_TIMEOUT_MS: "-5" })).toBe(60_000);
});

test("agentTimeoutMs reads process.env when no env is passed", () => {
  // The default-parameter arm; asserting its value would couple the test to an ambient variable.
  expect(agentTimeoutMs()).toBeGreaterThan(0);
});

test("no agent tool exposes a timeout parameter to the calling model", () => {
  for (const spec of AGENT_TOOL_SPECS) {
    expect(Object.keys(spec.schema)).not.toContain("timeout");
    expect(Object.keys(spec.schema)).not.toContain("timeoutMs");
  }
});

test("all twelve async agents are registered, and preflight is not", () => {
  const names = AGENT_TOOL_SPECS.map((s) => s.name).sort();
  expect(names).toEqual(
    [
      "assessImpact",
      "checkResourceUsage",
      "explainWhy",
      "findConflicts",
      "findDecisions",
      "findExpert",
      "findOwners",
      "getCatchup",
      "getGlossary",
      "getPeerContext",
      "getServiceExcellence",
      "getTeamHuddle",
    ].sort(),
  );
  expect(names).not.toContain("runPreflight");
});

test("explainWhy returns the brief markdown as the first content block", async () => {
  const client = briefClient("s1", "## Why\n\nBecause of PR #412.");
  const deps = { getClient: async () => client };
  const out = await specFor("explainWhy").run(deps, { ref: "src/a.ts" });
  expect(out.isError).toBeUndefined();
  expect(out.content[0]?.text).toContain("Because of PR #412.");
});

test("the typed findings ride along as a second content block", async () => {
  const client = briefClient("s1", "brief");
  const deps = { getClient: async () => client };
  const out = await specFor("getCatchup").run(deps, {});
  expect(out.content).toHaveLength(2);
  expect(out.content[1]?.text).toContain("gaps");
});

test("a brief error becomes an MCP error result, never a throw", async () => {
  const handlers = new Map<string, Array<(p: unknown) => void>>();
  const client = {
    onNotification(m: string, h: (p: unknown) => void): void {
      const l = handlers.get(m) ?? [];
      l.push(h);
      handlers.set(m, l);
    },
    async call<T>(_m: string, _p?: unknown): Promise<T> {
      queueMicrotask(() => {
        for (const h of handlers.get("why.briefError") ?? []) {
          h({ sessionId: "s1", error: "no index" });
        }
      });
      return { sessionId: "s1" } as T;
    },
    async disconnect(): Promise<void> {},
  };
  const out = await specFor("explainWhy").run({ getClient: async () => client }, { ref: "x" });
  expect(out.isError).toBe(true);
  expect(out.content[0]?.text).toContain("no index");
});

test("failBriefsForClient rejects a brief in flight on that client", async () => {
  const handlers = new Map<string, Array<(p: unknown) => void>>();
  const client = {
    onNotification(m: string, h: (p: unknown) => void): void {
      const l = handlers.get(m) ?? [];
      l.push(h);
      handlers.set(m, l);
    },
    async call<T>(_m: string, _p?: unknown): Promise<T> {
      return { sessionId: "s1" } as T;
    },
    async disconnect(): Promise<void> {},
  };
  const running = specFor("explainWhy").run({ getClient: async () => client }, { ref: "x" });
  await Promise.resolve();
  failBriefsForClient(client, new Error("IPC connection closed"));
  const out = await running;
  expect(out.isError).toBe(true);
});

test("a tool gives up after NIMBUS_MCP_TIMEOUT_MS, not after the limit of the CLI", async () => {
  const names = ["NIMBUS_MCP_TIMEOUT_MS", "NIMBUS_BRIEF_TIMEOUT_MS"] as const;
  const before = names.map((name) => [name, process.env[name]] as const);
  process.env["NIMBUS_MCP_TIMEOUT_MS"] = "30";
  process.env["NIMBUS_BRIEF_TIMEOUT_MS"] = "2000";
  const client = {
    ...briefClient("s1", "never sent"),
    call: async <T>(): Promise<T> => ({ sessionId: "s1" }) as T,
  };
  try {
    const out = await specFor("explainWhy").run({ getClient: async () => client }, { ref: "x" });
    expect(out.isError).toBe(true);
    expect(out.content[0]?.text).toContain("timed out after 30 ms");
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("a gateway that goes away during the call is one error result, and nothing the server crashes on", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: Event): void => {
    unhandled.push((e as Event & { reason?: unknown }).reason);
    e.preventDefault();
  };
  globalThis.addEventListener("unhandledrejection", onUnhandled);
  try {
    const open = Promise.withResolvers<never>();
    const client = {
      onNotification(): void {},
      call: (): Promise<never> => open.promise,
      async disconnect(): Promise<void> {},
    };
    const running = specFor("explainWhy").run({ getClient: async () => client }, { ref: "x" });
    await new Promise((r) => setTimeout(r, 0));
    // The order `connection.ts` sees: the close handler first, then the calls the transport still held.
    const gone = new Error("IPC connection closed");
    failBriefsForClient(client, gone);
    await new Promise((r) => setTimeout(r, 5));
    open.reject(gone);
    const out = await running;
    expect(out.isError).toBe(true);
    expect(out.content[0]?.text).toContain("nimbus start");
    await new Promise((r) => setTimeout(r, 10));
  } finally {
    globalThis.removeEventListener("unhandledrejection", onUnhandled);
  }
  expect(unhandled).toEqual([]);
});

test("failBriefsForClient on a client with no router in flight is a no-op", () => {
  expect(() => {
    failBriefsForClient({}, new Error("IPC connection closed"));
  }).not.toThrow();
});

test("two agent calls on one client share a single router", async () => {
  const bound: string[] = [];
  const handlers = new Map<string, Array<(p: unknown) => void>>();
  let n = 0;
  const client = {
    onNotification(m: string, h: (p: unknown) => void): void {
      bound.push(m);
      const l = handlers.get(m) ?? [];
      l.push(h);
      handlers.set(m, l);
    },
    async call<T>(method: string, _p?: unknown): Promise<T> {
      n += 1;
      const sessionId = `s${String(n)}`;
      const agent = method.slice("agents.".length);
      queueMicrotask(() => {
        for (const h of handlers.get(`${agent}.briefReady`) ?? []) {
          h({ sessionId, brief: `brief-${sessionId}`, findings: {} });
        }
      });
      return { sessionId } as T;
    },
    async disconnect(): Promise<void> {},
  };
  const deps = { getClient: async () => client };
  const first = await specFor("explainWhy").run(deps, { ref: "x" });
  const second = await specFor("explainWhy").run(deps, { ref: "y" });
  expect(first.content[0]?.text).toBe("brief-s1");
  expect(second.content[0]?.text).toBe("brief-s2");
  // A second router would re-register the pair; one router binds `why` exactly once.
  expect(bound.filter((m) => m === "why.briefReady")).toHaveLength(1);
});

test("a transport that cannot deliver notifications is reported, not left to time out", async () => {
  // Without this the waiter never settles and the 60 s timeout blames the agent.
  const client: IpcCallable = {
    async call<T>(): Promise<T> {
      return { sessionId: "s1" } as T;
    },
    async disconnect(): Promise<void> {},
  };
  const out = await specFor("explainWhy").run({ getClient: async () => client }, { ref: "x" });
  expect(out.isError).toBe(true);
  expect(out.content[0]?.text).toContain("cannot receive agent notifications");
});

test("a stopped gateway is reported with the start hint", async () => {
  const out = await specFor("getCatchup").run(
    { getClient: (): Promise<never> => Promise.reject(new GatewayUnavailableError()) },
    {},
  );
  expect(out.isError).toBe(true);
  expect(out.content[0]?.text).toContain("nimbus start");
});

test("a non-GatewayUnavailable connect failure is surfaced verbatim", async () => {
  const out = await specFor("getCatchup").run(
    {
      getClient: (): Promise<never> => Promise.reject(new Error("socket busy")),
    },
    {},
  );
  expect(out.isError).toBe(true);
  expect(out.content[0]?.text).toBe("Nimbus: socket busy");
});

test("a non-Error connect failure is stringified", async () => {
  const out = await specFor("getCatchup").run(
    {
      getClient: (): Promise<never> => Promise.reject("boom"),
    },
    {},
  );
  expect(out.isError).toBe(true);
  expect(out.content[0]?.text).toBe("Nimbus: boom");
});

test("an agents.* call that fails outright becomes an error result, not a throw", async () => {
  const client = {
    onNotification(_m: string, _h: (p: unknown) => void): void {},
    async call<T>(_m: string, _p?: unknown): Promise<T> {
      throw new Error("Method not found");
    },
    async disconnect(): Promise<void> {},
  };
  const out = await specFor("findExpert").run(
    { getClient: async () => client },
    { topicOrFile: "auth" },
  );
  expect(out.isError).toBe(true);
  expect(out.content[0]?.text).toBe("Nimbus: Method not found");
});

test("a transport-dead agents.* call reports the gateway-down guidance", async () => {
  const client = {
    onNotification(_m: string, _h: (p: unknown) => void): void {},
    async call<T>(_m: string, _p?: unknown): Promise<T> {
      throw new Error("IPC connection closed");
    },
    async disconnect(): Promise<void> {},
  };
  const out = await specFor("findConflicts").run(
    { getClient: async () => client },
    { file: "a.ts" },
  );
  expect(out.isError).toBe(true);
  expect(out.content[0]?.text).toContain("nimbus start");
});
