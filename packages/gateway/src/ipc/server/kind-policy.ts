import { CONSENT_ANSWER_BY_KIND } from "../_lib/owner-kinds.ts";
import type { ClientKind } from "./client-kind.ts";
import { RpcMethodError } from "./rpc-error.ts";

/**
 * What the MCP server (`packages/cli/src/mcp`) calls, and nothing else (I63). `agents.*` are the
 * read-only briefs; each one that is not for an outside agent refuses this kind itself.
 * `scripts/ci/mcp-method-parity.test.ts` holds this equal to the MCP server's own calls.
 */
export const MCP_METHODS: ReadonlySet<string> = new Set([
  "capture.describe",
  // For an agent's own submissions; no released MCP server calls it.
  "capture.mine",
  "capture.state",
  "capture.status",
  "capture.submit",
  "connector.listStatus",
  // Called by released MCP servers only.
  "gateway.ping",
  "index.queryItems",
  "index.searchRanked",
  "metrics.dora",
  "people.list",
]);

export function mcpMayCall(method: string): boolean {
  return MCP_METHODS.has(method) || method.startsWith("agents.");
}

export interface KindPolicy {
  /** Throws for a method that this connection's kind may not call. */
  requireMayCall(clientId: string, method: string): void;
  /** Whether this connection may answer an approval question, so whether it may be asked one. */
  mayAnswer(clientId: string): boolean;
  forget(clientId: string): void;
}

export function createKindPolicy(
  kindOf: (clientId: string) => ClientKind,
  log: (line: string) => void = (line) => void process.stderr.write(`${line}\n`),
): KindPolicy {
  const warned = new Set<string>();
  return {
    requireMayCall(clientId, method) {
      if (kindOf(clientId) !== "mcp" || mcpMayCall(method)) return;
      throw new RpcMethodError(
        -32000,
        "ERR_MCP_FORBIDDEN_METHOD: a connection that declared mcp may only call what the MCP server uses",
      );
    },
    mayAnswer(clientId) {
      const kind = kindOf(clientId);
      if (kind === "unknown" && !warned.has(clientId)) {
        warned.add(clientId);
        log(
          "ipc: a program that did not say what it is (session.declareKind) was asked for an approval; a later release will refuse this",
        );
      }
      return CONSENT_ANSWER_BY_KIND[kind];
    },
    forget(clientId) {
      warned.delete(clientId);
    },
  };
}
