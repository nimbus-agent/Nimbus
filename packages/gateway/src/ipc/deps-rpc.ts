// `deps.auditHistory` (Phase 12 slice 8, W10): the per-repository version history of one package, from merged
// dependency-bot PRs and the local manifest's version history, each version with the incidents slice 7's rule
// correlates with it. A plain read of the local index: no model, no outside call, no write.
//
//   deps.auditHistory { pkg: string (1..214 after trim), service?: string } -> DepsAuditHistory & { markdown }
//
// Served only to the owner kinds (`OWNER_READ_BY_KIND`: cli, ui, editor), checked before the params and before any
// query; an unknown or ambiguous `service` is -32602. Local socket only: the `deps` namespace is in
// `FORBIDDEN_OVER_LAN` (I5); not on the Tauri allowlist (I7), the HTTP API or the MCP server. A demo gateway serves it
// (a read of the demo index).

import type { Database } from "bun:sqlite";

import { assembleDepsAuditHistory } from "../agents/_lib/deps-audit-history.ts";
import { sqlDepsAuditLocalReaders } from "../agents/_lib/deps-audit-queries.ts";
import type { DepsAuditHistory } from "../agents/_lib/deps-audit-types.ts";
import { mergedBotPrsForPackage, sqlDepsReaders } from "../agents/_lib/deps-queries.ts";
import { renderDepsAuditHistory } from "../agents/_lib/render.ts";
import { dispatchByMethod, type RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import { isOwnerReadKind } from "./_lib/owner-kinds.ts";
import type { ClientKind } from "./server/client-kind.ts";

export const DEPS_AUDIT_HISTORY_METHOD = "deps.auditHistory";
export const MAX_DEPS_AUDIT_PKG_LEN = 214;
const MAX_DEPS_AUDIT_SERVICE_LEN = 256;
const KNOWN_KEYS: ReadonlySet<string> = new Set(["pkg", "service"]);

export const DEPS_FORBIDDEN_CLIENT =
  "ERR_DEPS_FORBIDDEN_CLIENT: deps.auditHistory is served only to the owner's own surfaces (the CLI, the desktop and the editor), on a connection that declared its kind";

export class DepsRpcError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
  }
}

export interface DepsRpcCtx {
  readonly db: Database;
  /** The read time; tests pin it. */
  readonly now?: () => number;
}

export type DepsCaller = { readonly kind: ClientKind };

export type DepsAuditHistoryReply = DepsAuditHistory & { readonly markdown: string };

const bad = (message: string): DepsRpcError =>
  new DepsRpcError(-32602, `${DEPS_AUDIT_HISTORY_METHOD}: ${message}`);

function boundedText(v: unknown, name: string, max: number): string {
  if (typeof v !== "string") throw bad(`${name} must be a string`);
  const t = v.trim();
  if (t.length === 0 || t.length > max) {
    throw bad(`${name} must be 1..${String(max)} characters after trimming`);
  }
  return t;
}

export function requireDepsAuditHistoryParams(params: unknown): {
  readonly pkg: string;
  readonly service?: string;
} {
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw bad("requires an object payload");
  }
  const p = params as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (!KNOWN_KEYS.has(key)) throw bad(`unknown parameter '${key.slice(0, 64)}'`);
  }
  const pkg = boundedText(p["pkg"], "pkg", MAX_DEPS_AUDIT_PKG_LEN);
  if (p["service"] === undefined) return { pkg };
  return { pkg, service: boundedText(p["service"], "service", MAX_DEPS_AUDIT_SERVICE_LEN) };
}

function handleAuditHistory(
  params: unknown,
  ctx: DepsRpcCtx,
  caller: DepsCaller,
): DepsAuditHistoryReply {
  // Checked before the params and before any query (I63): a refused kind never touches the index.
  if (!isOwnerReadKind(caller.kind)) throw new DepsRpcError(-32000, DEPS_FORBIDDEN_CLIENT);
  const input = requireDepsAuditHistoryParams(params);
  const readAtMs = (ctx.now ?? Date.now)();
  const result = assembleDepsAuditHistory(
    {
      // The finding groups (the only reader that takes `projectRepos`) are never read here.
      deps: sqlDepsReaders(ctx.db, { projectRepos: {} }),
      mergedBumps: (pkg) => mergedBotPrsForPackage(ctx.db, pkg),
      local: sqlDepsAuditLocalReaders(ctx.db),
    },
    { ...input, readAtMs },
  );
  if (!result.ok) throw bad(result.message);
  const { ok: _ok, ...history } = result;
  return { ...history, markdown: renderDepsAuditHistory(history) };
}

export async function dispatchDepsRpc(
  method: string,
  params: unknown,
  ctx: DepsRpcCtx,
  caller: DepsCaller,
): Promise<RpcMissOrHit> {
  return dispatchByMethod<DepsRpcCtx, unknown>(method, params, ctx, {
    [DEPS_AUDIT_HISTORY_METHOD]: (p, c) => handleAuditHistory(p, c, caller),
  });
}
