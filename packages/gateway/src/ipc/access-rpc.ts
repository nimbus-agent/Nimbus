/**
 * `access.draft { policy, only? }`: a pull request that takes unused AWS permissions out of one policy
 * (I72 (f)). Served only to a connection that declared `cli` or `ui`; the `access` namespace is refused over
 * LAN (I5) and is not on the Tauri allowlist (I7), HTTP, MCP or ChatOps. Each write asks the owner on this
 * connection. A run that stops is an answer, not an error: it says why, and which branch it left.
 */
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { type AccessDraftOutcome, draftAccess } from "../access/draft.ts";
import type { DraftRequest } from "../access/draft-plan.ts";
import { readAccessState } from "../access/read.ts";
import { loadAccessReviewConfig } from "../config/access-review-toml.ts";
import type { AccessDraftHandle } from "../engine/access-draft-executor.ts";
import { isOwnerWriteKind } from "./_lib/owner-kinds.ts";
import type { ClientKind } from "./server/client-kind.ts";

export const ACCESS_DRAFT_METHOD = "access.draft";
const NAME_MAX = 2048;
const ONLY_MAX = 200;

export class AccessRpcError extends Error {
  override readonly name = "AccessRpcError";
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
  }
}

const invalid = (what: string): AccessRpcError =>
  new AccessRpcError(-32602, `${ACCESS_DRAFT_METHOD}: ${what}`);
const refused = (code: string, why: string): AccessRpcError =>
  new AccessRpcError(-32000, `${code}: ${why}`);

export interface AccessRpcCtx {
  readonly db: Database;
  readonly configDir: string | undefined;
  readonly handle: AccessDraftHandle | undefined;
}

const isName = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "" && v.length <= NAME_MAX;

function requestOf(params: unknown): DraftRequest {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw invalid("params must be an object");
  }
  const { policy, only = [], ...others } = params as Record<string, unknown>;
  if (Object.keys(others).length > 0) throw invalid("only policy and only are known");
  if (!isName(policy)) throw invalid("policy must be the name or ARN of a policy");
  if (!Array.isArray(only) || only.length > ONLY_MAX || !only.every(isName)) {
    throw invalid("only must be a list of permissions");
  }
  return { policy, only };
}

export async function accessDraft(
  params: unknown,
  ctx: AccessRpcCtx,
  caller: { readonly kind: ClientKind; readonly clientId: string },
): Promise<AccessDraftOutcome> {
  if (!isOwnerWriteKind(caller.kind)) {
    throw refused(
      "ERR_ACCESS_FORBIDDEN_CLIENT",
      "a draft is served only to a connection that declared cli or ui",
    );
  }
  const request = requestOf(params);
  if (ctx.handle === undefined || ctx.configDir === undefined) {
    throw refused("ERR_ACCESS_DRAFT_UNAVAILABLE", "this gateway cannot draft a pull request");
  }
  const loaded = loadAccessReviewConfig(ctx.configDir);
  if (loaded.kind === "error") throw invalid(loaded.message);
  if (!loaded.config.aws) throw invalid("set `aws = true` under [access_review] in nimbus.toml");
  return draftAccess(
    {
      handle: ctx.handle,
      state: readAccessState(ctx.db),
      config: loaded.config,
      clientId: caller.clientId,
      now: Date.now(),
      hex: randomBytes(4).toString("hex"),
    },
    request,
  );
}
