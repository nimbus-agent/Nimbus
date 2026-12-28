/** How the MCP server reaches the gateway: the one connection, its loss, and what an agent is told. */

import { describe, expect, it, test } from "bun:test";
import {
  AGENT_TOOLS_UNSUPPORTED_MESSAGE,
  type ConnectionEnv,
  createDeps,
  GATEWAY_DOWN_MESSAGE,
  GatewayUnavailableError,
  type IpcCallable,
  isDisconnectError,
} from "./adapter.ts";
import { supportsClose, supportsNotifications } from "./client-surface.ts";
import { gatewayDownMessage } from "./errors.ts";
import { captureStdio, fakeClient, spec } from "./testing/adapter.test-helpers.ts";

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
