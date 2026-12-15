// `POST /v1/clips/pdf` (I65): the labeled clipper token under the `pdf` scope, the request body,
// the per-token download limit, then the PDF clip seam, whose outcome maps to one status per error
// code. The download, extraction, validation (I32) and ingest live behind `ClipPdfWriteSurface`.
import { ClipValidationError } from "../../clips/clip-ingest.ts";
import type { ClipPdfError, PdfClipRequest } from "../../clips/pdf/clip-pdf-service.ts";
import { bearerToken, tokenFingerprint } from "../http-auth.ts";
import type { RateLimitCheck } from "../http-rate-limit.ts";
import { requireBearerAuth } from "./bearer-auth.ts";
import { MAX_PDF_DOWNLOADS_PER_WINDOW, PDF_BUSY_RETRY_AFTER_SECONDS } from "./constants.ts";
import { jsonResponse, rateLimitHeaders, recordRejection } from "./responses.ts";
import type { ClipPdfWriteSurface, ResolvedRoute, WriteRouteContext } from "./types.ts";

const MAX_URL_CHARS = 2048;
const MAX_TITLE_CHARS = 300;

/**
 * The reply status for each error the PDF clip seam can return (spec § Replies). Every upstream
 * failure is a 502 so a PDF host's sign-in wall never reads as the gateway's own 401/403; the
 * `error` code is what tells the cases sharing a status apart.
 */
export const PDF_ERROR_STATUS: Readonly<Record<ClipPdfError, number>> = Object.freeze({
  host_not_allowed: 403,
  auth_required: 502,
  fetch_failed: 502,
  not_pdf: 422,
  too_large: 413,
  no_text: 422,
  extract_failed: 422,
  busy: 429,
  proxy_configured: 503,
  extract_unavailable: 503,
  internal_error: 500,
});

/**
 * The request body: `url` (≤ 2,048 characters, parseable), `capturedAt` (epoch ms, a non-negative
 * integer), optional `tags` (strings) and optional `title` (≤ 300 characters, the tab title).
 * Unknown keys — a `label` among them — are dropped, so nothing else in the body reaches the seam.
 */
export function parsePdfClipRequest(parsed: unknown): PdfClipRequest {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ClipValidationError("body must be a JSON object");
  }
  const o = parsed as Record<string, unknown>;
  const url = o["url"];
  if (
    typeof url !== "string" ||
    url.length === 0 ||
    url.length > MAX_URL_CHARS ||
    !URL.canParse(url)
  ) {
    throw new ClipValidationError(`url must be a URL of at most ${MAX_URL_CHARS} chars`, "url");
  }
  const capturedAt = o["capturedAt"];
  if (typeof capturedAt !== "number" || !Number.isSafeInteger(capturedAt) || capturedAt < 0) {
    throw new ClipValidationError("capturedAt (epoch ms) is required", "capturedAt");
  }
  const tags = o["tags"];
  if (tags !== undefined && !(Array.isArray(tags) && tags.every((t) => typeof t === "string"))) {
    throw new ClipValidationError("tags must be a string array", "tags");
  }
  const title = o["title"];
  if (title !== undefined && (typeof title !== "string" || title.length > MAX_TITLE_CHARS)) {
    throw new ClipValidationError(`title must be at most ${MAX_TITLE_CHARS} chars`, "title");
  }
  return {
    url,
    capturedAt,
    ...(tags === undefined ? {} : { tags: [...(tags as string[])] }),
    ...(title === undefined ? {} : { title }),
  };
}

function reject(
  ctx: WriteRouteContext,
  route: ResolvedRoute,
  fingerprint: string,
  status: number,
  body: { readonly error: string } & Record<string, string>,
  headers: Record<string, string>,
): Response {
  recordRejection(ctx, {
    actionType: route.rejectAction,
    tokenFingerprint: fingerprint,
    resultCode: status,
    reason: body.error,
  });
  return jsonResponse(body, status, headers);
}

/** `429 busy`, with a small fixed `Retry-After`: the slot frees when the running clip ends. */
function refuseBusy(
  ctx: WriteRouteContext,
  route: ResolvedRoute,
  fingerprint: string,
  headers: Record<string, string>,
): Response {
  return reject(
    ctx,
    route,
    fingerprint,
    429,
    { error: "busy" },
    {
      ...headers,
      "Retry-After": String(PDF_BUSY_RETRY_AFTER_SECONDS),
    },
  );
}

export async function runClipPdfRoute(
  ctx: WriteRouteContext,
  route: ResolvedRoute,
  fingerprint: string,
  limit: RateLimitCheck,
  req: Request,
  parsed: unknown,
): Promise<Response> {
  // resolveRoute guarantees ctx.clipPdf is defined for every clipPdf-kind route.
  const surface = ctx.clipPdf as ClipPdfWriteSurface;
  const auth = await requireBearerAuth(ctx, route, fingerprint, req, limit, (t) =>
    surface.verifyToken(t),
  );
  if (auth instanceof Response) return auth;

  let request: PdfClipRequest;
  try {
    request = parsePdfClipRequest(parsed);
  } catch (e) {
    const field = e instanceof ClipValidationError ? e.field : undefined;
    const body = { error: "invalid_request", ...(field === undefined ? {} : { field }) };
    return reject(ctx, route, fingerprint, 400, body, rateLimitHeaders(limit));
  }

  // The slot first: a `busy` refusal costs no download budget, so a client retrying on `busy`
  // never turns it into `rate_limited`. A race into a taken slot is still refused by the seam.
  if (surface.busy()) return refuseBusy(ctx, route, fingerprint, rateLimitHeaders(limit));

  // Per verified token, before any address check or ledger row: what one token can download.
  const dl = ctx.rateLimiter.check(
    `pdf-dl:${tokenFingerprint(bearerToken(req))}`,
    MAX_PDF_DOWNLOADS_PER_WINDOW,
  );
  const headers = rateLimitHeaders(dl);
  if (!dl.allowed) {
    const retryAfter = Math.max(0, Math.ceil((dl.resetMs - ctx.nowMs()) / 1000));
    return reject(
      ctx,
      route,
      fingerprint,
      429,
      { error: "rate_limited" },
      {
        ...headers,
        "Retry-After": String(retryAfter),
      },
    );
  }

  try {
    // `auth.label` is the VERIFIED label: it becomes the ledger rows' `source_id`, never a body field.
    const out = await surface.clip(request, auth.label);
    if (out.ok) {
      const { id, status, pages, truncated } = out;
      return jsonResponse({ id, status, pages, truncated }, 200, headers);
    }
    if (out.error === "busy") return refuseBusy(ctx, route, fingerprint, headers);
    // `host` is present only when the requested URL's own host was refused (the caller named it).
    const body = { error: out.error, ...(out.host === undefined ? {} : { host: out.host }) };
    return reject(ctx, route, fingerprint, PDF_ERROR_STATUS[out.error], body, headers);
  } catch {
    return reject(ctx, route, fingerprint, 500, { error: "internal_error" }, headers);
  }
}
