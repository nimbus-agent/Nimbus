/**
 * I67's two write boundaries: what leaves the IPC server for a connection that is not the owner's
 * (`maskOutbound`, applied by `ClientSession.writeOutbound` through the transform `ipc/server/server.ts`
 * sets on every session) and what leaves the HTTP API (`maskHttpResponse`, the only return of the
 * `Bun.serve` `fetch` in `ipc/http-server.ts`). Both run `maskForAgent` with the guard context boot set;
 * with no context (a process that never booted the guard) nothing is masked. Both also take out who a ticket is
 * assigned to (`assignee-ids.ts`), with or without a context.
 */
import type { Database } from "bun:sqlite";
import type { JsonRpcErrorBody, JsonRpcOutbound } from "../ipc/jsonrpc.ts";
import { bodyWithoutAssigneeIds, withoutAssigneeIds } from "./assignee-ids.ts";
import { type GuardContext, getGuardContext } from "./guard-context.ts";
import { type MaskOptions, maskForAgent, maskStringsForAgent } from "./mask.ts";
import { replaceStrings, toJsonTree } from "./mask-json.ts";

/** The two HTTP documents that never carry index data: the health check and the OpenAPI document. */
const UNMASKED_HTTP_PATHS: ReadonlySet<string> = new Set(["/v1/health", "/v1/openapi.json"]);

/**
 * Ruling T7-1: the admin console's static files (`/admin`, `/admin/*`, the predicate `http-server.ts` routes to
 * `handleAdminConsole`, which serves only shipped files) are constant HTML/CSS/JS, never index data; masking
 * them while the guard is out of date would turn digit runs in the shipped code into stand-ins. The console's
 * data comes from `/v1/admin/*`, which stays masked.
 */
function isAdminConsoleAsset(req: Request, path: string): boolean {
  return req.method === "GET" && (path === "/admin" || path.startsWith("/admin/"));
}

/** Statuses that carry no body. */
const BODYLESS_STATUSES: ReadonlySet<number> = new Set([204, 304]);

/** The body sent when a response could not be masked: never the unmasked body. */
export const HTTP_MASK_FAILED_BODY = { error: "guard_mask_failed" } as const;

/** The body sent when a route handler threw: never its message or stack, which may quote a row or a request. */
export const HTTP_HANDLER_FAILED_BODY = { error: "internal_error" } as const;

/** The fixed 500 for a handler that threw (also `Bun.serve`'s `error` handler in `ipc/http-server.ts`). */
export function httpHandlerFailedResponse(): Response {
  return Response.json(HTTP_HANDLER_FAILED_BODY, { status: 500 });
}

/**
 * The HTTP API's one way out (I67, ruling F-2): `handle(req)` masked by `maskHttpResponse`. A handler that
 * throws becomes `httpHandlerFailedResponse()`, which is masked like any other response.
 */
export async function maskedHttpFetch(
  db: Database,
  req: Request,
  handle: (req: Request) => Promise<Response>,
): Promise<Response> {
  let res: Response;
  try {
    res = await handle(req);
  } catch {
    res = httpHandlerFailedResponse();
  }
  return maskHttpResponse(db, req, res);
}

/**
 * `msg` as a connection that is not the owner's may see it: `result`, `params` and the whole `error` body
 * (`message` and `data`) masked in ONE `maskForAgent` call per message, so one value keeps one stand-in
 * number across them. `jsonrpc`, `id` and `method` are the protocol's and the caller's own, never masked.
 * Throws if the masker does (a DB error); the session then sends a fixed error, never this message.
 */
export function maskOutbound(db: Database, whole: JsonRpcOutbound): JsonRpcOutbound {
  const msg = withoutAssigneeIds(whole);
  const ctx = getGuardContext();
  if (ctx === undefined) return msg;
  const now = Date.now();
  if ("method" in msg) {
    return msg.params === undefined
      ? msg
      : { ...msg, params: maskForAgent(db, ctx, msg.params, now) };
  }
  if ("error" in msg) {
    // `maskForAgent` replaces strings only, so the copy keeps the body's shape (`code` stays a number).
    return { ...msg, error: maskForAgent(db, ctx, msg.error, now) as JsonRpcErrorBody };
  }
  return { ...msg, result: maskForAgent(db, ctx, msg.result, now) };
}

/**
 * `application/json`, any `+json` type (SCIM's `application/scim+json`) or any `text/*`. A body with no content
 * type counts as text: `Bun.serve` sends a string body that names none as `text/plain`.
 */
export function isMaskedContentType(header: string | null): "json" | "text" | undefined {
  if (header === null) return "text";
  const type = (header.split(";")[0] ?? "").trim().toLowerCase();
  if (type === "application/json" || type.endsWith("+json")) return "json";
  if (type.startsWith("text/")) return "text";
  return undefined;
}

/** A body read as free text, never as a name field (`MaskOptions`). */
const PROSE: MaskOptions = { strings: "prose" };

/**
 * The Prometheus scrape (`/metrics`, spec G4: masked like every other body) is prose masked by fingerprint
 * only, also while the guard is out of date: its sample values are a machine's numbers, and a 10-digit counter
 * forced to a phone stand-in would make the scrape unparsable.
 */
const METRICS_PATH = "/metrics";
const METRICS: MaskOptions = { strings: "prose", fingerprintsOnly: true };

/**
 * The body masked as JSON when it parses (its string values are field values), else as one prose string; the
 * original text when nothing is masked. A `text/*` body is prose: a short one such as "Not Found" is no name.
 */
function maskBody(
  db: Database,
  ctx: GuardContext,
  body: string,
  kind: "json" | "text",
  path: string,
): string {
  const now = Date.now();
  if (path === METRICS_PATH) return maskForAgent(db, ctx, body, now, METRICS) as string;
  if (kind === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return maskForAgent(db, ctx, body, now, PROSE) as string;
    }
    const strings = new Set<string>();
    const tree = toJsonTree(parsed, strings);
    const masked = maskStringsForAgent(db, ctx, strings, now);
    return masked.size === 0 ? body : JSON.stringify(replaceStrings(tree, masked));
  }
  return maskForAgent(db, ctx, body, now, PROSE) as string;
}

/**
 * `res` as the HTTP API may send it (I67). A JSON, `+json` or `text/*` body is masked; status, status text
 * and headers are kept, minus `content-length` (the masked body has its own). Passed through unchanged: a
 * `HEAD` request, a response with no body, a 204 or 304, `/v1/health`, `/v1/openapi.json`, a GET of the admin console's
 * static files (`/admin`, `/admin/*`), and any other content type (an image, a
 * script, a download). `/metrics` is masked by fingerprint only, also while out of date (`METRICS`). Fails closed: a body that cannot be masked becomes a 500 with `HTTP_MASK_FAILED_BODY`.
 */
export async function maskHttpResponse(
  db: Database,
  req: Request,
  res: Response,
): Promise<Response> {
  const ctx = getGuardContext();
  if (req.method === "HEAD" || res.body === null || BODYLESS_STATUSES.has(res.status)) return res;
  const path = new URL(req.url).pathname;
  if (UNMASKED_HTTP_PATHS.has(path) || isAdminConsoleAsset(req, path)) return res;
  const kind = isMaskedContentType(res.headers.get("content-type"));
  if (kind === undefined) return res;
  try {
    const own = bodyWithoutAssigneeIds(await res.text());
    const body = ctx === undefined ? own : maskBody(db, ctx, own, kind, path);
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(body, { status: res.status, statusText: res.statusText, headers });
  } catch {
    return Response.json(HTTP_MASK_FAILED_BODY, { status: 500 });
  }
}
