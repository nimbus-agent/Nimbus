import { failBriefsForClient } from "../lib/agent-brief-request.ts";
import { type IpcCallable, supportsClose } from "./client-surface.ts";
import { ConnectDeadlineError, MCP_CONNECT_TIMEOUT_MS, withDeadline } from "./connect-deadline.ts";
import { GatewayUnavailableError, isDisconnectError } from "./errors.ts";
import { makeReconnectingClient } from "./reconnecting-client.ts";
import { type AdapterDeps, AGENT_TOOLS_UNSUPPORTED_MESSAGE } from "./tool-runtime.ts";

/** Injectable connection primitives so tests avoid real sockets. */
export interface ConnectionEnv {
  readState(): Promise<{ socketPath: string } | undefined>;
  connect(socketPath: string): Promise<IpcCallable>;
  /**
   * Whether this connection targets a demo-rooted gateway (`CliPlatformPaths.demo === true`).
   * Optional, defaulting to `false`, so every hand-built test `ConnectionEnv` stays valid — only
   * `createProductionDeps()` sets it, from its paths resolver (the real one unless injected).
   */
  demo?: boolean;
  /**
   * How long to wait for the connect and for the startup `session.declareKind` answer before the
   * gateway counts as unavailable. Optional; defaults to {@link MCP_CONNECT_TIMEOUT_MS}.
   */
  timeoutMs?: number;
}

export function createDeps(env: ConnectionEnv): AdapterDeps {
  let cached: IpcCallable | null = null;
  let connecting: Promise<IpcCallable> | null = null;
  // Owner decision: a gateway that rejects `session.declareKind` as an unsupported method serves
  // briefs it cannot attribute, so the agent tools are withdrawn and the nine read-only index tools
  // — which were never ledgered and never claimed to be — keep working. Warning on stderr alone was
  // not enough: editor-spawned MCP servers usually discard stderr, so the operator got unrecorded
  // briefs while `nimbus prove` reported a clean scope.
  let agentToolsDisabled = false;
  const invalidate = (): void => {
    cached = null;
  };
  // P2-26: a gateway that accepts but never answers must read as "unavailable", and `close()` must
  // not wait on it. `closed` ends any connect still pending; `unavailableUntil` keeps the next
  // caller (the capture-tool probe follows the agent-tool probe at startup) from waiting the whole
  // deadline again on the same dead end.
  const timeoutMs = env.timeoutMs ?? MCP_CONNECT_TIMEOUT_MS;
  let markClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  let unavailableUntil = 0;
  const unavailable = (): GatewayUnavailableError =>
    new GatewayUnavailableError({ demo: env.demo === true });
  const giveUp = (e: unknown): GatewayUnavailableError => {
    if (e instanceof ConnectDeadlineError && e.reason === "timeout") {
      unavailableUntil = Date.now() + timeoutMs;
    }
    return unavailable();
  };
  const openConnection = async (): Promise<IpcCallable> => {
    const state = await env.readState();
    if (state === undefined) {
      throw new GatewayUnavailableError({ demo: env.demo === true });
    }
    let raw: IpcCallable;
    const attempt = env.connect(state.socketPath);
    try {
      raw = await withDeadline(attempt, timeoutMs, closed);
    } catch (e) {
      // A connect that finishes after the deadline must not leave its socket (and the process) open.
      void attempt.then(
        (late) => late.disconnect().catch(() => {}),
        () => {},
      );
      throw giveUp(e);
    }
    const client = makeReconnectingClient(raw, invalidate);
    // The `call`-failure hook above only fires when a call fails, and while awaiting a brief there
    // is no call in flight — a solitary in-flight brief would otherwise sit out the full agent
    // timeout after the gateway dies. `onClose` fires on an UNEXPECTED transport close only (never
    // on an ordinary `disconnect()`), at most once per connection, which is what makes it safe to
    // leave bound with no teardown path.
    //
    // The router is keyed on `client` (the wrapper) because that is what getClient() returns, while
    // onClose lives on `raw`. Passing `raw` here would look up a key that was never inserted, miss
    // silently, and leave every waiter to time out.
    if (supportsClose(raw)) {
      raw.onClose((err: Error) => {
        failBriefsForClient(client, err);
        invalidate();
      });
    }
    // I29: identify this connection as MCP so the gateway records briefs served over it as egress.
    // Best-effort — an older gateway without `session.declareKind` must not break the adapter.
    try {
      await withDeadline(client.call("session.declareKind", { kind: "mcp" }), timeoutMs, closed);
      agentToolsDisabled = false;
    } catch (e) {
      if (e instanceof ConnectDeadlineError) {
        // No answer: not an old gateway (that one answers "method not found") but a hung one.
        // Release the socket and take the down-gateway path: tools stay registered and a call
        // reports "Gateway is not running", as it does for a gateway that is not there at all.
        await raw.disconnect().catch(() => {});
        throw giveUp(e);
      }
      if (isDisconnectError(e)) {
        // `client.call`'s own catch (inside `makeReconnectingClient`) already invalidated the
        // cache and disconnected `raw` — this is a dead connection, not an old gateway. Printing
        // the "upgrade the gateway" warning here would misdiagnose a transport drop as a missing
        // RPC method, and re-caching `client` below would hand out a connection already known
        // dead. Return it uncached instead: the caller's next real call on it fails with the same
        // disconnect error and self-heals via `invalidate()` on the `getClient()` after that — the
        // same path an ordinary mid-call disconnect already takes.
        return client;
      }
      // Older gateway: it would still serve briefs, but it cannot attribute them, so nothing would
      // reach the egress ledger. The agent tools are therefore withheld — see `agentToolsDisabled`
      // above. The stderr warning is kept (it is the only place the full reason fits) but is no
      // longer the sole signal, because an editor-spawned server's stderr usually goes nowhere.
      // stderr is safe here: the MCP protocol channel is stdout.
      agentToolsDisabled = true;
      process.stderr.write(
        "nimbus-mcp: gateway does not support session.declareKind; agent briefs served over MCP would NOT appear in the egress ledger, so the agent tools are DISABLED on this connection. The read-only index tools still work. Upgrade the gateway.\n",
      );
    }
    cached = client;
    return client;
  };
  return {
    async getClient(): Promise<IpcCallable> {
      if (cached !== null) {
        return cached;
      }
      if (Date.now() < unavailableUntil) {
        throw unavailable();
      }
      connecting ??= openConnection().finally(() => {
        connecting = null;
      });
      return connecting;
    },
    agentToolsDisabledReason(): string | undefined {
      return agentToolsDisabled ? AGENT_TOOLS_UNSUPPORTED_MESSAGE : undefined;
    },
    // Reused from `ConnectionEnv.demo` (see `createProductionDeps`, the initial-connect path
    // above) — the SAME source, so the mid-connection-drop path in `runTool` never disagrees with
    // the "gateway is unavailable" message the initial connect would have shown.
    demo: env.demo === true,
    async close(): Promise<void> {
      // A connect still in flight is ended (`markClosed`) and then awaited: dropping it would leave
      // its socket open and the process alive. A failed or abandoned connect has nothing to release
      // here (`openConnection` disconnects a socket that connects late).
      markClosed();
      const pending = connecting;
      const client = pending === null ? cached : await pending.catch(() => null);
      cached = null;
      if (client !== null) {
        await client.disconnect().catch(() => {});
      }
    },
  };
}
