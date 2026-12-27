import type { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

import { type FolderStatus, filesystemRootsStatus } from "../files/roots-status.ts";
import { addRegisteredRoot, canonicalizeRootPath } from "../index/registered-roots-store.ts";
import { dispatchByMethod, type RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import type { ClientKind } from "./server/client-kind.ts";

export class FilesystemRpcError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "FilesystemRpcError";
    this.rpcCode = rpcCode;
  }
}

export type FilesystemRpcContext = {
  configDir: string;
  db?: Database | undefined;
  /** The connection's declared kind; `filesystem.rootsStatus` refuses an outside one. */
  clientKind?: ClientKind | undefined;
};

/**
 * Which callers are told the owner's folder paths (they carry the user's name): the local owner,
 * `unknown` included (`nimbus status` and `doctor` declare no kind). TOTAL over `ClientKind`.
 */
export const ROOTS_STATUS_BY_KIND: Readonly<Record<ClientKind, boolean>> = {
  cli: true,
  ui: true,
  editor: true,
  unknown: true,
  mcp: false,
  http: false,
  chatops: false,
  fleet: false,
  push: false,
};

interface EnsureRootResult {
  readonly path: string;
  readonly added: boolean;
}

/**
 * Register a local git repository as a blame/index root. Local-only (LAN-forbidden,
 * see FORBIDDEN_OVER_LAN). The caller supplies a path; the destination is the
 * config-pinned `registered-roots.json`. Requires an existing directory with a
 * `.git` entry — this structurally rejects `C:\` / `/`. The registered root takes
 * effect on the next gateway start (assemble merges it into the syncable roots).
 */
function handleEnsureRoot(params: unknown, ctx: FilesystemRpcContext): EnsureRootResult {
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw new FilesystemRpcError(-32602, "params must be an object");
  }
  const raw = (params as Record<string, unknown>)["path"];
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new FilesystemRpcError(-32602, "params.path is required");
  }
  const canonical = canonicalizeRootPath(raw);
  if (canonical === null) {
    throw new FilesystemRpcError(-32602, "path does not resolve");
  }
  if (!statSync(canonical).isDirectory()) {
    throw new FilesystemRpcError(-32602, "path is not a directory");
  }
  if (!existsSync(join(canonical, ".git"))) {
    throw new FilesystemRpcError(-32602, "not a git repository");
  }
  const added = addRegisteredRoot(ctx.configDir, canonical);
  return { path: canonical, added };
}

/**
 * What each configured folder added to the index. Local-only (the namespace is forbidden over LAN),
 * and never part of `diag.snapshot` or `gateway.ping`, which are not.
 */
function handleRootsStatus(_params: unknown, ctx: FilesystemRpcContext): { roots: FolderStatus[] } {
  if (!ROOTS_STATUS_BY_KIND[ctx.clientKind ?? "unknown"]) {
    throw new FilesystemRpcError(-32001, "filesystem.rootsStatus is for the local owner only");
  }
  if (ctx.db === undefined) {
    throw new FilesystemRpcError(-32603, "Local index is not available");
  }
  return { roots: filesystemRootsStatus(ctx.db, ctx.configDir) };
}

export async function dispatchFilesystemRpc(
  method: string,
  params: unknown,
  ctx: FilesystemRpcContext,
): Promise<RpcMissOrHit> {
  return dispatchByMethod<FilesystemRpcContext>(method, params, ctx, {
    "filesystem.ensureRoot": handleEnsureRoot,
    "filesystem.rootsStatus": handleRootsStatus,
  });
}
