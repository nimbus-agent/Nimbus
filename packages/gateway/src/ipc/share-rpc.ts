import type { Database } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { LazyMeshToolMap } from "../connectors/lazy-mesh/tool-map.ts";
import { isOwnerCodeServerToolKey } from "../connectors/owner-code-server.ts";
import { asRecord } from "../connectors/unknown-record.ts";
import { isReplayableToolId } from "../share/read-tool-registry.ts";
import { buildRecipeFromSession } from "../share/recipe.ts";
import { replayShare, type ToolRunOutcome } from "../share/recipe-runner.ts";
import { serializeShareFileToYaml } from "../share/recipe-yaml.ts";
import type { ShareFile } from "../share/share-format.ts";
import { type CreateShareRequest, createShare, type ShareSink } from "../share/share-gate.ts";
import { listReceivedShares } from "../share/share-inbox-store.ts";
import { ensureShareKeypair } from "../share/share-keypair.ts";
import { getShareRecord, listShareRecords, pruneExpiredShares } from "../share/share-store.ts";
import {
  loadShareBytes,
  parseShareFile,
  verifyShareFromBytes,
  verifyShareFromInput,
} from "../share/verify-share.ts";
import type { ConsentOrigin } from "../util/consent-broker.ts";
import { type SafeFetchDeps, safeFetch } from "../util/safe-fetch.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  dispatchByMethod,
  type RpcMethodHandlerMap,
  type RpcMissOrHit,
} from "./_lib/dispatch-by-method.ts";
import {
  OWNER_WRITE_BY_KIND,
  SHARE_ANSWER_BY_KIND,
  SHARE_CREATE_BY_KIND,
} from "./_lib/owner-kinds.ts";
import { requireNonEmptyStringParam } from "./rpc-params.ts";
import type { ClientKind } from "./server/client-kind.ts";

/** A `ShareRpcError` carries the JSON-RPC error code surfaced by the dispatcher chain. */
export class ShareRpcError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "ShareRpcError";
    this.rpcCode = rpcCode;
  }
}

/**
 * Config-pinned HTTP sink (the only host the `--http` share sink may target). `url === ""` means the
 * http sink is not configured → `share.create` with an http sink fails closed. The bearer token is
 * Vault-only (Non-Negotiable #3): config holds only the Vault key NAME (`authVaultKey`).
 */
export interface ShareHttpSinkConfig {
  readonly url: string;
  readonly authHeaderName?: string;
  readonly authVaultKey?: string;
}

/** Pre-resolved session content handed to `createShare`'s sync `collectSession`. */
export interface ShareSessionContent {
  readonly turns: readonly { role: "user" | "assistant"; text: string; timestamp: number }[];
  readonly toolCalls: readonly {
    toolId: string;
    service: string;
    params: unknown;
    status: string;
  }[];
}

export interface ShareRpcCtx {
  readonly db: Database;
  readonly vault: NimbusVault;
  /** Origin display label embedded in the signed share body (e.g. the hostname). */
  readonly label: string;
  readonly now: () => number;
  /**
   * Pre-resolves the session content (async). `share.create` awaits this, then hands `createShare` a
   * sync closure over the result — keeping `createShare`'s sync `collectSession` contract intact.
   */
  readonly collectSession: (sessionId: string) => Promise<ShareSessionContent>;
  /**
   * The OWNER-HITL approval round-trip. In production this MUST route to the fail-closed
   * `shareConsent` broker (wired in `platform/assemble.ts`, D21-extension): a denied/timed-out
   * approval persists + signs NOTHING. Never an always-true stub.
   */
  readonly requestApproval: (
    sessionId: string,
    kind: string,
    sink: string,
    preview: unknown,
    redactionSet: readonly string[],
    /** Where the share goes (shown to the owner), and the connection whose call raised it. */
    extra: { readonly destination: string | null; readonly origin: ConsentOrigin },
  ) => Promise<boolean>;
  readonly recordAudit: (e: {
    actionType: string;
    hitlStatus: string;
    actionJson: string;
    timestamp: number;
    sessionId?: string;
  }) => void;
  /**
   * Owner-side answer to a pending approval → `shareConsent.respondIf`. True only if the request
   * exists and `mayAnswer` accepts the connection that raised it; otherwise it stays pending.
   */
  readonly respondApproval: (
    requestId: string,
    approved: boolean,
    mayAnswer: (origin: ConsentOrigin | undefined) => boolean,
  ) => boolean;
  readonly httpSink: ShareHttpSinkConfig;
  /** The resolver and `fetch` the http sink uses. Tests supply them; production leaves it out. */
  readonly httpDeps?: SafeFetchDeps;
  /**
   * The live connector tool map for recipe replay (Slice 8c). Mesh-backed in production
   * (`platform/assemble.ts`). A tool absent from the map → `missing-connector`. Read-only by
   * construction: the runner only ever invokes tools the positive allowlist classifies read-only.
   */
  readonly listReplayTools: () => Promise<LazyMeshToolMap>;
  /**
   * Deliver an already-approved, already-signed share to a federation peer (origin emit, Slice 8d).
   * Returns `true` if delivered, `false` if the peer is unknown/unreachable — the persisted+signed
   * share remains as a local artifact either way. Optional: wired in Task 12; absent in tests.
   */
  readonly deliverToPeer?: (share: ShareFile, peerId: string) => Promise<boolean>;
}

/** The connection calling a share method: its id and the kind it declared. */
export interface ShareCaller {
  readonly clientId: string;
  readonly kind: ClientKind;
}

/** What a share handler sees: the assembled context plus the calling connection. */
export type ShareCallCtx = ShareRpcCtx & { readonly caller: ShareCaller };

/** Refuse a caller whose kind the table does not allow (I27/I63), before anything else runs. */
function requireKind(allowed: boolean, what: string): void {
  if (allowed) return;
  throw new ShareRpcError(
    -32000,
    `ERR_SHARE_FORBIDDEN_CLIENT: ${what} is served only to the owner's own surfaces, on a connection that declared its kind`,
  );
}

/** Where a share goes, as the owner is shown it: a file path, the http endpoint's host, a peer. */
function destinationOf(
  sink: ShareSink,
  filePath: string | undefined,
  ctx: ShareRpcCtx,
): string | null {
  if (sink.type === "file") return filePath ?? null;
  if (sink.type === "peer") return sink.peerId;
  try {
    return new URL(ctx.httpSink.url).host;
  } catch {
    return null;
  }
}

/** `ERR_INVALID_PARAMS: <key> (non-empty string) required`, as a `ShareRpcError`. */
function requireString(params: unknown, key: string): string {
  return requireNonEmptyStringParam(params, key, ShareRpcError);
}

/**
 * Whether `p` is an absolute path on `platform`, with nothing left to resolve against a working
 * directory: on Windows a drive letter and a separator, or a UNC path (a rooted `\x` or a
 * drive-relative `C:x` still depends on the process's current drive or directory).
 */
export function isAbsoluteSharePath(p: string, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return p.startsWith("/");
  // A device (`\\.\`) or verbatim (`\\?\`) path could name a pipe or device; only `\\?\X:\` is allowed.
  if (/^[\\/]{2}[.?][\\/]/.test(p)) return /^\\\\\?\\[A-Za-z]:\\/.test(p);
  return /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}[^\\/]/.test(p);
}

/** Parse the caller's `sink` selector into a {@link ShareSink} + (for the file sink) a target path. */
function parseSink(params: unknown): { sink: ShareSink; filePath?: string } {
  const rec = asRecord(params) ?? {};
  const s = asRecord(rec["sink"]) ?? { type: "file" };
  const type = s["type"];
  if (type === "http") return { sink: { type: "http", url: "" } };
  if (type === "peer") {
    const peerId = typeof s["peerId"] === "string" ? s["peerId"] : "";
    return { sink: { type: "peer", peerId } };
  }
  if (type === undefined || type === "file") {
    const path = typeof s["path"] === "string" ? s["path"] : undefined;
    // Never resolved against the Gateway's own directory: the caller sends an absolute path.
    if (path !== undefined && !isAbsoluteSharePath(path, process.platform)) {
      throw new ShareRpcError(-32602, "ERR_INVALID_PARAMS: sink.path must be an absolute path");
    }
    return { sink: { type: "file" }, ...(path === undefined ? {} : { filePath: path }) };
  }
  // Reject an unrecognized sink rather than silently coercing it to a file write.
  throw new ShareRpcError(-32602, `ERR_INVALID_PARAMS: unknown sink.type ${JSON.stringify(type)}`);
}

/** Escape a caller-supplied literal so it is matched verbatim (no regex injection / ReDoS). */
function literalToRegExp(s: string): RegExp {
  return new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`), "g");
}

async function emitFile(filePath: string, json: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await Bun.write(filePath, json);
}

/** How long the http sink may take to answer. */
const HTTP_SINK_TIMEOUT_MS = 30_000;

/** Refused before the owner is asked: approving a share that can go nowhere would sign it for nothing. */
function requireHttpSink(ctx: ShareRpcCtx): void {
  if (ctx.httpSink.url !== "") return;
  throw new ShareRpcError(
    -32603,
    "ERR_SHARE_HTTP_SINK_UNCONFIGURED: --http needs url under [share.http_sink] in nimbus.toml",
  );
}

async function emitHttp(ctx: ShareRpcCtx, share: ShareFile, json: string): Promise<void> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (ctx.httpSink.authHeaderName !== undefined && ctx.httpSink.authVaultKey !== undefined) {
    const token = await ctx.vault.get(ctx.httpSink.authVaultKey);
    if (token !== null) {
      headers[ctx.httpSink.authHeaderName] = token;
    }
  }
  // SSRF-safe (private-IP blocked). The host is the config-pinned [share.http_sink].url and no other:
  // a followed redirect would take the share and the token elsewhere, or drop the body and answer 200.
  const res = await safeFetch(
    ctx.httpSink.url,
    {
      method: "POST",
      headers,
      body: json,
      redirect: "manual",
      signal: AbortSignal.timeout(HTTP_SINK_TIMEOUT_MS),
    },
    ctx.httpDeps,
  );
  if (res.ok) return;
  const hint =
    res.status >= 300 && res.status < 400
      ? " (a redirect is not followed: put the final address in url under [share.http_sink])"
      : "";
  throw new ShareRpcError(
    -32603,
    `ERR_SHARE_HTTP_SINK_REFUSED: the endpoint answered HTTP ${res.status}${hint}. The share was not delivered; it is stored on this machine as ${share.contentHash}`,
  );
}

/** Run one mesh tool and normalize the outcome for the replay runner. Read-only: callers gate first. */
async function runReplayTool(
  tools: LazyMeshToolMap,
  toolId: string,
  params: unknown,
): Promise<ToolRunOutcome> {
  // I42, second layer: `isReplayableToolId` already refuses every user-MCP key, so the replay runner
  // never hands one here today. This keeps a user-registered server's tool unrunnable from a share
  // even if the classifier is ever broadened — such a tool counts as absent from the replay map.
  if (isOwnerCodeServerToolKey(toolId)) {
    return { kind: "unavailable" };
  }
  const tool = tools[toolId];
  if (tool === undefined || typeof tool.execute !== "function") {
    return { kind: "unavailable" };
  }
  try {
    await tool.execute(params);
    return { kind: "ran", ok: true };
  } catch (e) {
    return { kind: "threw", message: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * What the caller limits the share to: an expiry in milliseconds from now, as an absolute time, and
 * literals to redact, as escaped patterns for the gate's redaction pass.
 */
function parseLimits(
  rec: Record<string, unknown>,
  now: number,
): Pick<CreateShareRequest, "expiresAt" | "callerPatterns"> {
  const ms = rec["expiresMs"];
  const literals = rec["redact"];
  return {
    expiresAt: typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? now + ms : null,
    callerPatterns: Array.isArray(literals)
      ? literals.filter((x): x is string => typeof x === "string").map(literalToRegExp)
      : [],
  };
}

const HANDLERS: RpcMethodHandlerMap<ShareCallCtx> = {
  // CREATE — the I27 outbound-share chokepoint: collect → redact → owner HITL → sign+persist → emit.
  "share.create": async (params, ctx) => {
    requireKind(SHARE_CREATE_BY_KIND[ctx.caller.kind], "share.create");
    const sessionId = requireString(params, "sessionId");
    const rec = asRecord(params) ?? {};
    const kind: "transcript" | "recipe" = rec["kind"] === "recipe" ? "recipe" : "transcript";
    const { sink, filePath } = parseSink(params);
    if (sink.type === "http") requireHttpSink(ctx);

    // Each kind reads only its own source: a recipe comes from tool_call_log, not session memory.
    const content =
      kind === "transcript" ? await ctx.collectSession(sessionId) : { turns: [], toolCalls: [] };
    const recipe =
      kind === "recipe" ? buildRecipeFromSession(ctx.db, sessionId, ctx.now) : undefined;
    // A mistyped or expired session: refused before the owner is asked to sign an empty share.
    if (content.turns.length + content.toolCalls.length + (recipe?.steps.length ?? 0) === 0) {
      throw new ShareRpcError(-32602, `There is nothing to share in session "${sessionId}".`);
    }
    const req: CreateShareRequest = { sessionId, kind, sink, ...parseLimits(rec, ctx.now()) };

    const result = await createShare(req, {
      db: ctx.db,
      vault: ctx.vault,
      label: ctx.label,
      now: ctx.now,
      collectSession: () => content,
      buildRecipe: (sid) => recipe ?? buildRecipeFromSession(ctx.db, sid, ctx.now),
      requestApproval: (preview, redactionSet) =>
        ctx.requestApproval(sessionId, kind, sink.type, preview, redactionSet, {
          destination: destinationOf(sink, filePath, ctx),
          origin: { clientId: ctx.caller.clientId, kind: ctx.caller.kind },
        }),
      recordAudit: ctx.recordAudit,
    });

    if (result.status !== "ok") {
      return { status: "rejected" } as const;
    }

    const json = JSON.stringify(result.share);
    if (sink.type === "file") {
      if (filePath !== undefined) {
        const wantsYaml = kind === "recipe" || /\.ya?ml$/i.test(filePath);
        const out = wantsYaml ? serializeShareFileToYaml(result.share) : json;
        await emitFile(filePath, out);
      }
    } else if (sink.type === "http") {
      await emitHttp(ctx, result.share, json);
    } else if (sink.type === "peer") {
      // Origin emit: createShare already ran the share.publish HITL + signed; deliver the
      // already-approved share to the peer over the federation wire. No hop is appended (origin,
      // hops stays 0). If the peer is unknown/unreachable, the share stays a persisted local artifact.
      const delivered = (await ctx.deliverToPeer?.(result.share, sink.peerId)) ?? false;
      return { status: "ok", contentHash: result.share.contentHash, delivered } as const;
    }
    return { status: "ok", contentHash: result.share.contentHash } as const;
  },

  "share.list": (params, ctx) => {
    const rec = asRecord(params) ?? {};
    const includeExpired = rec["includeExpired"] === true;
    return { shares: listShareRecords(ctx.db, { now: ctx.now(), includeExpired }) };
  },

  // Inbound forwarded shares received as inert, viewable/replayable artifacts (Slice 8d).
  "share.inbox": (params, ctx) => {
    const includeAll = asRecord(params)?.["all"] === true;
    return { inbox: listReceivedShares(ctx.db, includeAll ? {} : { limit: 200 }) };
  },

  "share.get": (params, ctx) => {
    const record = getShareRecord(ctx.db, requireString(params, "contentHash"));
    return { share: record ?? null };
  },

  "share.pubkey": async (_params, ctx) => {
    const kp = await ensureShareKeypair(ctx.vault);
    return { pubkey: kp.pubkeyB64 };
  },

  "share.verify": async (params, ctx) => {
    const rec = asRecord(params) ?? {};
    if (typeof rec["input"] === "string") {
      return await verifyShareFromInput(rec["input"], { now: ctx.now() });
    }
    if (typeof rec["bytesB64"] === "string") {
      const bytes = Uint8Array.from(Buffer.from(rec["bytesB64"], "base64"));
      return verifyShareFromBytes(bytes, { now: ctx.now() });
    }
    throw new ShareRpcError(-32602, "ERR_INVALID_PARAMS: input (url/path) or bytesB64 required");
  },

  "share.prune": (_params, ctx) => {
    requireKind(OWNER_WRITE_BY_KIND[ctx.caller.kind], "share.prune");
    return { removed: pruneExpiredShares(ctx.db, ctx.now()) };
  },

  // REPLAY (Slice 8c) — load + verify a share, then re-run its read-only tool calls locally and diff
  // each step against the shared original. Read-only + LLM-free: the runner executes a tool only when
  // the POSITIVE allowlist (read-tool-registry) classifies it read-only — never by HITL absence.
  "share.replay": async (params, ctx) => {
    const rec = asRecord(params) ?? {};
    let bytes: Uint8Array;
    if (typeof rec["input"] === "string") {
      bytes = await loadShareBytes(rec["input"]);
    } else if (typeof rec["bytesB64"] === "string") {
      bytes = Uint8Array.from(Buffer.from(rec["bytesB64"], "base64"));
    } else {
      throw new ShareRpcError(-32602, "ERR_INVALID_PARAMS: input (url/path) or bytesB64 required");
    }
    const verify = verifyShareFromBytes(bytes, { now: ctx.now() });
    const share = parseShareFile(bytes);
    if (share === null) {
      throw new ShareRpcError(-32602, "ERR_INVALID_PARAMS: not a share file");
    }
    // Fail closed on an unverifiable share. Replay drives real outbound calls against the owner's
    // live credentialed mesh, from a file a third party supplied — so verification must GATE it.
    // It was previously computed here and then ignored: replay ran unconditionally and the CLI
    // printed `signature: INVALID` only after the calls had already gone out.
    if (!verify.ok && rec["allowUnsigned"] !== true) {
      const why = verify.errors.length > 0 ? verify.errors.join("; ") : "verification failed";
      throw new ShareRpcError(
        -32602,
        `ERR_UNVERIFIED_SHARE: refusing to replay (${why}). Pass allowUnsigned to override.`,
      );
    }
    // Resolve the mesh LAZILY. `listReplayTools()` runs ensureCredentialConnectorsRunning +
    // ensureUserMcpConnectorsRunning, so calling it eagerly let a share with zero replayable steps
    // force-spawn every credential connector and every user-registered MCP server.
    let toolsPromise: Promise<LazyMeshToolMap> | undefined;
    const report = await replayShare(share, {
      isReadOnly: isReplayableToolId,
      run: async (toolId, p) => {
        toolsPromise ??= ctx.listReplayTools();
        return runReplayTool(await toolsPromise, toolId, p);
      },
    });
    return { verify, report };
  },

  // Owner answers a pending approval — mirrors federation.preflightRespond.
  // An editor may answer only its own connection's request (owner ruling 2026-12-21); an answer it
  // may not give reads as `matched: false`, the same as an unknown id.
  "share.approvalRespond": (params, ctx) => {
    const may = SHARE_ANSWER_BY_KIND[ctx.caller.kind];
    requireKind(may !== "none", "share.approvalRespond");
    const rec = asRecord(params) ?? {};
    const self = ctx.caller.clientId;
    const matched = ctx.respondApproval(
      requireString(params, "requestId"),
      rec["approved"] === true,
      may === "any" ? () => true : (origin) => origin?.clientId === self,
    );
    return { matched };
  },
} as const;

export function dispatchShareRpc(
  method: string,
  params: unknown,
  ctx: ShareCallCtx,
): Promise<RpcMissOrHit> {
  return dispatchByMethod(method, params, ctx, HANDLERS);
}
