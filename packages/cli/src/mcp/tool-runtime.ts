// packages/cli/src/mcp/tool-runtime.ts

/**
 * The one construction site for an MCP `ToolResult`, and the one wrapper that turns a failure into
 * one.
 *
 * Lives apart from `adapter.ts` for the same reason `errors.ts` and `client-surface.ts` do:
 * `adapter.ts` imports `AGENT_TOOL_SPECS` (a runtime value) from `agent-tools.ts`, so anything
 * `agent-tools.ts` needs at runtime cannot come back out of `adapter.ts`. That extraction stopped
 * one file short and left `runAgentTool` re-implementing the error envelope inline four times —
 * two independent construction sites for the same shape, only one of them behind `runTool`'s tests.
 *
 * This module imports only `errors.ts` and `client-surface.ts`, so no cycle is possible.
 */

import type { z } from "zod";
import type { IpcCallable } from "./client-surface.ts";
import { GatewayUnavailableError, gatewayDownMessage, isDisconnectError } from "./errors.ts";

export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

export interface AdapterDeps {
  /** Returns a connected client, reusing a cached connection while it is healthy. */
  getClient(): Promise<IpcCallable>;
  /**
   * Why the agent-classified tools cannot be served on the current connection, or `undefined` when
   * they can. Set when the gateway rejected `session.declareKind` as an unsupported method: such a
   * gateway still serves briefs but cannot attribute them, so nothing reaches the egress ledger and
   * `nimbus prove` reports a clean scope over unrecorded output.
   *
   * Optional so every test fake and every `ConnectionEnv`-built deps object stays valid without a
   * stub; absent means "no known reason", which is the correct reading for a hand-built deps.
   */
  agentToolsDisabledReason?(): string | undefined;
  /**
   * The `--agent <kit>` value this server was started with (D-AD-13), when there is one: the
   * label every capture and proposal from this connection carries, in place of the client's
   * declared name. Display only.
   */
  agentKit?: string;
  /**
   * Whether this connection targets a demo-rooted gateway (`CliPlatformPaths.demo === true`).
   * Optional, defaulting to `false` — a hand-built test fake or an old `ConnectionEnv`-built deps
   * object stays valid without a stub. Read by the mid-connection-drop path in `runTool` so a
   * `--demo` user is told to restart the demo gateway, never the real one.
   */
  demo?: boolean;
  /**
   * Release the gateway connection this deps object opened (the cached client and any connect still
   * in flight). Optional for the same reason as the members above. `runMcpServerStdio` calls it once
   * its input ends: an open IPC socket keeps the event loop alive, so without it the process
   * outlives the editor's stdin.
   */
  close?(): Promise<void>;
}

export interface ToolSpec {
  name: string;
  description: string;
  schema: Record<string, z.core.$ZodType>;
  run(deps: AdapterDeps, args: Record<string, unknown>): Promise<ToolResult>;
}

/**
 * Shown when an agent-classified tool is reached on a gateway that cannot attribute its output.
 *
 * Every `nimbus <cmd>` named here must be a real command. `nimbus restart` does not exist — it is
 * not in `COMMAND_NAMES` — and naming it sent the operator to a dead end at the exact moment they
 * were told how to fix something. `nimbus update` is the one entry point: on a package-manager
 * install it prints the channel's upgrade command, and on a direct install it refuses with a manual
 * download hint until the per-OS installers ship. `tool-runtime.test.ts` checks every `nimbus <cmd>` in this string
 * against the registry, the same way `audit:readme-cli` does for the docs.
 */
export const AGENT_TOOLS_UNSUPPORTED_MESSAGE =
  "Nimbus: this gateway is too old to record MCP-served agent briefs in the egress ledger " +
  "(it rejects session.declareKind), so the agent tools are disabled rather than served " +
  "unrecorded — `nimbus prove` would otherwise report a clean scope over output it never saw. " +
  "Fix: upgrade the Nimbus gateway (`nimbus update`), then restart this MCP client. " +
  "The read-only index tools are unaffected and remain available.";

export function jsonResult(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

export function errorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Obtain a client and run `fn`, converting all failures into MCP error results (never a throw). */
export async function runTool(
  deps: AdapterDeps,
  fn: (c: IpcCallable) => Promise<ToolResult>,
): Promise<ToolResult> {
  let client: IpcCallable;
  try {
    client = await deps.getClient();
  } catch (e) {
    if (e instanceof GatewayUnavailableError) {
      return errorResult(e.message);
    }
    return errorResult(`Nimbus: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    return await fn(client);
  } catch (e) {
    if (isDisconnectError(e)) {
      return errorResult(gatewayDownMessage(deps.demo === true));
    }
    return errorResult(`Nimbus: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * `runTool` plus the degraded-gateway refusal every agent-classified tool shares.
 *
 * The refusal is checked AFTER `getClient()` (inside `runTool`'s callback) on purpose: the reason
 * is only knowable once a connection has been opened and `session.declareKind` attempted, and a
 * gateway that is merely DOWN must still report "gateway is not running", not "upgrade it".
 *
 * This is the second half of the fail-closed behaviour. The first half is registration — a server
 * built against a gateway already known to be too old never lists these tools at all
 * (`buildMcpServer`). This path covers the case registration cannot: a gateway that was fine when
 * the server started and was replaced by an older one on a later reconnect.
 */
export async function runAgentClassifiedTool(
  deps: AdapterDeps,
  fn: (c: IpcCallable) => Promise<ToolResult>,
): Promise<ToolResult> {
  return await runTool(deps, async (c) => {
    const blocked = deps.agentToolsDisabledReason?.();
    return blocked === undefined ? await fn(c) : errorResult(blocked);
  });
}
