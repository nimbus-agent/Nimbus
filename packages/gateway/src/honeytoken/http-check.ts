import { isMaskedContentType } from "../guard/mask-boundaries.ts";
import { honeytokensActive, redactHoneytokens } from "./match.ts";
import { caughtHoneytoken } from "./report.ts";

/** The HTTP API's honeytoken check (I69): a request that holds a planted decoy, and an answer that would. */

/** Above every route's own body limit. */
export const HTTP_CHECK_MAX_BODY_BYTES = 16 * 1024 * 1024;

const refused = (status: number, error: string): Response => Response.json({ error }, { status });

/** The path with every segment that is not a plain word replaced, so the alert's detail quotes nothing. */
function routeOf(path: string): string {
  return path
    .split("/")
    .map((part) => (/^[a-z][a-z0-9.-]{0,24}$/.test(part) ? part : part === "" ? "" : "*"))
    .join("/");
}

async function readUpTo(req: Request, max: number): Promise<Uint8Array | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req.body ?? []) {
    size += chunk.byteLength;
    if (size > max) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * The request to hand on, or the answer that refuses it. A body is read once and handed on in a new `Request`. With
 * no decoy planted the request is returned untouched.
 */
export async function checkHttpRequest(req: Request): Promise<Request | Response> {
  if (!honeytokensActive()) return req;
  const url = new URL(req.url);
  const detail = `${req.method} ${routeOf(url.pathname)}`;
  const head = [url.pathname + url.search, ...req.headers.values()];
  if (caughtHoneytoken(head, "http", detail)) return refused(400, "bad_request");
  if (req.body === null || req.method === "GET" || req.method === "HEAD") return req;
  const body = await readUpTo(req, HTTP_CHECK_MAX_BODY_BYTES);
  if (body === undefined) return refused(413, "payload_too_large");
  if (caughtHoneytoken(new TextDecoder().decode(body), "http", detail)) {
    return refused(400, "bad_request");
  }
  return new Request(req.url, {
    method: req.method,
    headers: req.headers,
    body,
    signal: req.signal,
  });
}

/** `res` with every decoy in a text body replaced. */
export async function redactHttpResponse(res: Response): Promise<Response> {
  if (!honeytokensActive() || res.body === null) return res;
  if (isMaskedContentType(res.headers.get("content-type")) === undefined) return res;
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(redactHoneytokens(await res.text()), {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/** Runs `handle` on a request that holds no decoy, and takes any decoy out of its answer. */
export async function withoutHoneytokenRequests(
  req: Request,
  handle: (checked: Request) => Promise<Response>,
): Promise<Response> {
  const checked = await checkHttpRequest(req);
  return checked instanceof Response ? checked : redactHttpResponse(await handle(checked));
}
