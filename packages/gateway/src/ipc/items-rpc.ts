import type { Database } from "bun:sqlite";

import { resolveItemByNumber, resolveItemsByBranch } from "../index/resolve-by-ref.ts";
import { resolveItemByUrl } from "../index/resolve-by-url.ts";
import type { TargetedFetchOutcome } from "../sync/targeted-fetch.ts";
import { dispatchByMethod, type RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import { fetchableOrUndefined } from "./_lib/fetchable.ts";
import { isOwnerReadKind } from "./_lib/owner-kinds.ts";
import { readItemReviews } from "./items-reviews.ts";
import type { ClientKind } from "./server/client-kind.ts";

/**
 * `items.resolve` (open to every connection kind: metadata-only reads of the local index) and
 * `items.fetch` (owner kinds only: it reaches out to a connector and writes an egress row).
 */

export class ItemsRpcError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "ItemsRpcError";
    this.rpcCode = rpcCode;
  }
}

export interface ItemsRpcCtx {
  readonly db: Database;
  /** Absent or rejecting ⇒ resolve answers without `fetchable`. */
  readonly resolveFetchable?: () => Promise<(host: string) => boolean>;
  /** Absent ⇒ items.fetch throws ItemsRpcError(-32001, "ERR_ITEMS_FETCH_UNAVAILABLE: …"). */
  readonly fetchItem?: (url: string, callerLabel?: string) => Promise<TargetedFetchOutcome>;
}

export type ItemsCaller = { readonly kind: ClientKind };

const STRING_MAX = 2_048;
const REFS_HEADS = "refs/heads/";
const RESOLVE_KEYS = new Set(["url", "service", "repo", "branch", "number", "type"]);

type ResolveParams =
  | { readonly form: "url"; readonly url: string }
  | {
      readonly form: "branch";
      readonly type: "pr" | "ci_run";
      readonly repo: string;
      readonly branch: string;
      readonly service?: string;
    }
  | {
      readonly form: "number";
      readonly service: string;
      readonly repo: string;
      readonly number: number;
    };

function invalid(m: string, msg: string): ItemsRpcError {
  return new ItemsRpcError(-32602, `${m}: ${msg}`);
}

function objectOf(m: string, raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ItemsRpcError(-32602, `${m} requires an object payload`);
  }
  return raw as Record<string, unknown>;
}

function str(m: string, p: Record<string, unknown>, key: string): string {
  const v = p[key];
  if (typeof v !== "string" || v.trim() === "" || v.length > STRING_MAX) {
    throw invalid(m, `${key} must be a non-empty string`);
  }
  return v.trim();
}

function parseResolve(raw: unknown): ResolveParams {
  const m = "items.resolve";
  const p = objectOf(m, raw);
  for (const key of Object.keys(p)) {
    if (!RESOLVE_KEYS.has(key)) throw invalid(m, `unknown parameter "${key}"`);
  }
  const forms = ["url", "branch", "number"].filter((k) => p[k] !== undefined);
  if (forms.length !== 1) throw invalid(m, "exactly one of url, branch or number is required");
  const type = p["type"];
  if (type !== undefined && type !== "pr" && type !== "ci_run") {
    throw invalid(m, 'type must be "pr" or "ci_run"');
  }

  if (forms[0] === "url") return parseUrlForm(m, p);
  if (forms[0] === "number") return parseNumberForm(m, p, type);
  return parseBranchForm(m, p, type);
}

function parseUrlForm(m: string, p: Record<string, unknown>): ResolveParams {
  for (const k of ["service", "repo", "type"]) {
    if (p[k] !== undefined) throw invalid(m, `${k} does not apply to a url lookup`);
  }
  return { form: "url", url: str(m, p, "url") };
}

function parseNumberForm(
  m: string,
  p: Record<string, unknown>,
  type: "pr" | "ci_run" | undefined,
): ResolveParams {
  if (type === "ci_run") throw invalid(m, "a number lookup is for pull requests only");
  const n = p["number"];
  if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) {
    throw invalid(m, "number must be a positive integer");
  }
  return { form: "number", service: str(m, p, "service"), repo: str(m, p, "repo"), number: n };
}

function parseBranchForm(
  m: string,
  p: Record<string, unknown>,
  type: "pr" | "ci_run" | undefined,
): ResolveParams {
  let branch = str(m, p, "branch");
  if (branch.startsWith(REFS_HEADS)) branch = branch.slice(REFS_HEADS.length);
  if (branch.trim() === "") throw invalid(m, "branch must not be empty");
  const kind = type ?? "pr";
  const repo = str(m, p, "repo");
  if (kind === "pr") {
    return { form: "branch", type: "pr", repo, branch, service: str(m, p, "service") };
  }
  return {
    form: "branch",
    type: "ci_run",
    repo,
    branch,
    ...(p["service"] === undefined ? {} : { service: str(m, p, "service") }),
  };
}

function parseFetch(raw: unknown): string {
  const m = "items.fetch";
  const p = objectOf(m, raw);
  for (const key of Object.keys(p)) {
    if (key !== "url") throw invalid(m, `unknown parameter "${key}"`);
  }
  return str(m, p, "url");
}

async function resolve(ctx: ItemsRpcCtx, raw: unknown): Promise<unknown> {
  const q = parseResolve(raw);
  if (q.form === "url") {
    const fetchable = await fetchableOrUndefined(ctx.resolveFetchable);
    return resolveItemByUrl(ctx.db, q.url, fetchable === undefined ? undefined : { fetchable });
  }
  if (q.form === "number") return resolveItemByNumber(ctx.db, q);
  return resolveItemsByBranch(ctx.db, q);
}

async function fetchOne(ctx: ItemsRpcCtx, caller: ItemsCaller, raw: unknown): Promise<unknown> {
  // The read table, though a fetch indexes the item and writes an egress row: slice 1's owner decision served it
  // to "owner kinds only (`cli`, `ui`, plus `editor` once slice 2 lands)" (I63).
  if (!isOwnerReadKind(caller.kind)) {
    throw new ItemsRpcError(
      -32000,
      "ERR_ITEMS_FETCH_FORBIDDEN_CLIENT: items.fetch is served only to the owner's own surfaces (the CLI, the desktop and the editor), on a connection that declared its kind",
    );
  }
  const url = parseFetch(raw);
  if (ctx.fetchItem === undefined) {
    throw new ItemsRpcError(
      -32001,
      "ERR_ITEMS_FETCH_UNAVAILABLE: the targeted-fetch seam is not available yet",
    );
  }
  return await ctx.fetchItem(url, `ipc:${caller.kind}`);
}

function reviewsOf(ctx: ItemsRpcCtx, caller: ItemsCaller, raw: unknown): unknown {
  // Checked before the params and before any query (I63): a refused kind never touches the index.
  if (!isOwnerReadKind(caller.kind)) {
    throw new ItemsRpcError(
      -32000,
      "ERR_ITEMS_REVIEWS_FORBIDDEN_CLIENT: items.reviews is served only to the owner's own surfaces (the CLI, the desktop and the editor), on a connection that declared its kind",
    );
  }
  const m = "items.reviews";
  const p = objectOf(m, raw);
  for (const key of Object.keys(p)) {
    if (key !== "id") throw invalid(m, `unknown parameter "${key}"`);
  }
  return readItemReviews(ctx.db, str(m, p, "id"));
}

export async function dispatchItemsRpc(
  method: string,
  params: unknown,
  ctx: ItemsRpcCtx,
  caller: ItemsCaller,
): Promise<RpcMissOrHit> {
  return dispatchByMethod<ItemsRpcCtx, unknown>(method, params, ctx, {
    "items.resolve": (raw) => resolve(ctx, raw),
    "items.fetch": (raw) => fetchOne(ctx, caller, raw),
    "items.reviews": async (raw) => reviewsOf(ctx, caller, raw),
  });
}
