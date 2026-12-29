import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { type LazyMeshToolMap, meshServerForToolKey } from "../connectors/lazy-mesh/tool-map.ts";
import { isOwnerCodeServerToolKey } from "../connectors/owner-code-server.ts";
import { asRecord } from "../connectors/unknown-record.ts";
import { EgressAppendFailedError } from "../egress/model-egress.ts";
import { recordShareEgress } from "../egress/share-egress.ts";
import { isReplayableToolId } from "../share/read-tool-registry.ts";
import { buildRecipeFromSession } from "../share/recipe.ts";
import { replayShare, type ToolRunOutcome } from "../share/recipe-runner.ts";
import { serializeShareFileToYaml } from "../share/recipe-yaml.ts";
import { readShareAt, type ShareFetchDeps, sendShare } from "../share/share-fetch.ts";
import type { ShareFile } from "../share/share-format.ts";
import { type CreateShareRequest, createShare, type ShareSink } from "../share/share-gate.ts";
import { listReceivedShares } from "../share/share-inbox-store.ts";
import { ensureShareKeypair } from "../share/share-keypair.ts";
import { getShareRecord, listShareRecords, pruneExpiredShares } from "../share/share-store.ts";
import {
  loadShareBytes,
  parseShareFile,
  type ShareReader,
  verifyShareFromBytes,
  verifyShareFromInput,
} from "../share/verify-share.ts";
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
import { type ShareCallCtx, type ShareRpcCtx, ShareRpcError } from "./share-rpc/context.ts";

export {
  type ShareCallCtx,
  type ShareHttpSinkConfig,
  type ShareRpcCtx,
  ShareRpcError,
} from "./share-rpc/context.ts";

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

/**
 * Awaits `work`. When the egress ledger did not take a line for one of its requests, that request was
 * not made (I29), and the caller is told what therefore did not happen.
 */
async function orNotLedgered<T>(
  work: Promise<T>,
  consequence: (e: EgressAppendFailedError) => string,
): Promise<T> {
  try {
    return await work;
  } catch (e) {
    if (!(e instanceof EgressAppendFailedError)) throw e;
    throw new ShareRpcError(
      -32603,
      `ERR_SHARE_NOT_LEDGERED: the egress ledger could not take the line for ${consequence(e)}`,
    );
  }
}

function fetchDepsOf(ctx: ShareRpcCtx): ShareFetchDeps {
  return {
    db: ctx.db,
    now: ctx.now,
    ...(ctx.httpDeps === undefined ? {} : { http: ctx.httpDeps }),
  };
}

/** Reads the share at an address the caller named. */
function shareReaderOf(ctx: ShareRpcCtx): ShareReader {
  return async (url) =>
    await orNotLedgered(readShareAt(url, fetchDepsOf(ctx)), (e) =>
      e.context?.["hop"] === 0
        ? "this request, so the address was not contacted"
        : "this request, so the redirect was not followed",
    );
}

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
  const res = await orNotLedgered(
    sendShare({ url: ctx.httpSink.url, headers, share, json }, fetchDepsOf(ctx)),
    () => `this share, so it was not sent; it is stored on this machine as ${share.contentHash}`,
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

/** One step to replay, and the hash of the share that names it: null when the file's hash is not that of its content. */
interface ReplayStep {
  readonly toolId: string;
  readonly params: unknown;
  readonly contentHash: string | null;
}

/**
 * Run one mesh tool, after its egress line, and normalize the outcome for the replay runner. Read-only:
 * callers gate first. A tool counts as absent when the gateway's own rule gives its key to no server:
 * the line names that server, never the service the share file names.
 */
async function runReplayTool(
  ctx: ShareRpcCtx,
  tools: LazyMeshToolMap,
  { toolId, params, contentHash }: ReplayStep,
): Promise<ToolRunOutcome> {
  // I42, second layer: `isReplayableToolId` already refuses every user-MCP key, so the replay runner
  // never hands one here today. This keeps a user-registered server's tool unrunnable from a share
  // even if the classifier is ever broadened — such a tool counts as absent from the replay map.
  if (isOwnerCodeServerToolKey(toolId)) {
    return { kind: "unavailable" };
  }
  const tool = tools[toolId];
  const service = meshServerForToolKey(toolId);
  if (tool === undefined || typeof tool.execute !== "function" || service === undefined) {
    return { kind: "unavailable" };
  }
  // I29: outside the `try`, so a line that cannot be written ends the replay instead of this step.
  recordShareEgress(
    ctx.db,
    { method: "share.replay.step", service, toolId, contentHash },
    ctx.now(),
  );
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
      return await verifyShareFromInput(rec["input"], shareReaderOf(ctx), { now: ctx.now() });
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
      bytes = await loadShareBytes(rec["input"], shareReaderOf(ctx));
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
    const contentHash = verify.contentHashValid ? share.contentHash : null;
    const replayed = replayShare(share, {
      isReadOnly: isReplayableToolId,
      run: async (toolId, params) => {
        toolsPromise ??= ctx.listReplayTools();
        return runReplayTool(ctx, await toolsPromise, { toolId, params, contentHash });
      },
    });
    const report = await orNotLedgered(
      replayed,
      () =>
        "a step of this replay, so the step was not run and the replay stopped; the ledger lists what left this machine before it",
    );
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
