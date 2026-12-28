import type { Database } from "bun:sqlite";

import { renderPrereview } from "../agents/_lib/prreview-render.ts";
import type { PrereviewBrief } from "../agents/_lib/prreview-types.ts";
import { buildPrereviewBrief, PrereviewError } from "../prreview/prreview-build.ts";
import {
  buildDraftPrereviewBrief,
  DraftParamError,
  type PrereviewDraft,
  PrereviewRepoNotIndexedError,
  parseDraft,
} from "../prreview/prreview-draft.ts";
import { dispatchByMethod, type RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import { isOwnerReadKind } from "./_lib/owner-kinds.ts";
import type { ClientKind } from "./server/client-kind.ts";

/**
 * `prreview.run` (Phase 10 "Automated PR pre-review"):
 *
 *   prreview.run { url } | { draft } -> { markdown, brief }
 *
 * `draft` (`prreview/prreview-draft.ts`) is a local branch that is not yet an indexed pull request: the forge
 * repo, its changed paths and optionally its line counts, from the editor's checkout. A draft whose repository
 * has no indexed pull request is refused with `data.code` `ERR_PREREVIEW_REPO_NOT_INDEXED`.
 *
 * Served only to a connection whose DECLARED kind is `cli`, `ui` or `editor` (an owner read, I63; checked first,
 * before any query): the brief quotes the owner's own past review text. The `prreview` namespace is
 * LAN-forbidden (I5, `ipc/lan-rpc.ts`) and not renderer-callable (I7: absent from the Tauri allowlist). No model
 * is reached: the answer is the deterministic render of a read-only brief (no runner, no synthesis, no egress).
 */

export class PrereviewRpcError extends Error {
  readonly rpcCode: number;
  readonly rpcData: { readonly code: string } | undefined;
  constructor(rpcCode: number, message: string, rpcData?: { readonly code: string }) {
    super(message);
    this.name = "PrereviewRpcError";
    this.rpcCode = rpcCode;
    this.rpcData = rpcData;
  }
}

export interface PrereviewRpcCtx {
  readonly db: Database;
  readonly now: () => number;
  /** The owner's person ids (`prreview/prreview-owner.ts`); the brief quotes only their reviews. */
  readonly resolveOwner: () => Promise<readonly string[]>;
}

export type PrereviewCaller = { readonly kind: ClientKind };

export type PrereviewResult = {
  readonly markdown: string;
  readonly brief: PrereviewBrief;
};

const URL_MAX = 2_048;

type Target = { readonly url: string } | { readonly draft: PrereviewDraft };

function targetOf(raw: unknown): Target {
  const m = "prreview.run";
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PrereviewRpcError(-32602, `${m} requires an object payload`);
  }
  const p = raw as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (key !== "url" && key !== "draft") {
      throw new PrereviewRpcError(-32602, `${m}: unknown parameter "${key}"`);
    }
  }
  if ("draft" in p) {
    if ("url" in p) throw new PrereviewRpcError(-32602, `${m}: pass url or draft, not both`);
    try {
      return { draft: parseDraft(p["draft"]) };
    } catch (e) {
      if (e instanceof DraftParamError) throw new PrereviewRpcError(-32602, `${m}: ${e.message}`);
      throw e;
    }
  }
  const url = p["url"];
  if (typeof url !== "string" || url.trim() === "" || url.length > URL_MAX) {
    throw new PrereviewRpcError(-32602, `${m}: url must be a non-empty string`);
  }
  return { url: url.trim() };
}

async function run(ctx: PrereviewRpcCtx, raw: unknown): Promise<PrereviewResult> {
  const target = targetOf(raw);
  const owner = await ctx.resolveOwner();
  try {
    const brief =
      "url" in target
        ? buildPrereviewBrief(ctx.db, target.url, ctx.now(), owner)
        : buildDraftPrereviewBrief(ctx.db, target.draft, ctx.now(), owner);
    return { markdown: `${renderPrereview(brief)}\n`, brief };
  } catch (e) {
    if (e instanceof PrereviewError) throw new PrereviewRpcError(-32602, e.message);
    if (e instanceof PrereviewRepoNotIndexedError) {
      throw new PrereviewRpcError(-32602, e.message, { code: e.code });
    }
    throw e;
  }
}

export async function dispatchPrereviewRpc(
  method: string,
  params: unknown,
  ctx: PrereviewRpcCtx,
  caller: PrereviewCaller,
): Promise<RpcMissOrHit> {
  return dispatchByMethod<PrereviewRpcCtx, unknown>(method, params, ctx, {
    "prreview.run": (raw) => {
      if (!isOwnerReadKind(caller.kind)) {
        throw new PrereviewRpcError(
          -32000,
          "ERR_PREREVIEW_FORBIDDEN_CLIENT: a pre-review is served only to the owner's own surfaces (the CLI, the desktop and the editor), on a connection that declared its kind",
        );
      }
      return run(ctx, raw);
    },
  });
}
