/**
 * The guarded download behind a PDF web clip — the I65 site (spec § The download).
 *
 * One manual redirect loop, at most 5 redirects (6 requests), inside one wall clock that covers
 * every lookup, every hop and the body. Each hop is planned (`pdf-hop.ts`: userinfo, trailing dot,
 * scheme, port, owner listing), its addresses resolved and classified, and then ONE `clip_fetch`
 * egress row is appended BEFORE anything is sent — `blocked` for a refusal, `authorized` otherwise.
 * An append failure aborts with `internal_error`: no row, no request. The request carries no
 * cookies, no `Authorization` and exactly three headers. A proxy in the environment is refused
 * outright, because a proxy resolves the name itself and the address check would prove nothing.
 *
 * Stated bound — DNS rebinding: as in `safeFetch`, the addresses are checked at `lookup` and
 * `fetch` resolves the name again, so a rebinding host can aim one request at a different address
 * between the two. For an unlisted host that request is a bodiless credential-free `GET` on 443,
 * whose answer must be a `%PDF-` body of at most 10 MiB that lands only in the owner's own index.
 * An unlisted hop is always `https:`, so what it reaches also rests on TLS certificate validation:
 * a rebound address must still present a valid certificate for the name. That protection is void
 * when the gateway runs with `NODE_TLS_REJECT_UNAUTHORIZED=0`. For a LISTED host the per-hop check
 * refuses `local` addresses at lookup, but a rebinding answer at `fetch` time can still reach a
 * `local`-class address (loopback included), over plain `http:` if the entry allows it; the owner's
 * listing of that name is what this bound rests on.
 */
import type { Database } from "bun:sqlite";
import { isIP } from "node:net";
import type { PdfHostEntry } from "../../config/clips-toml.ts";
import { recordClipFetchEgress } from "../../egress/clip-fetch-egress.ts";
import { unbracketHost } from "../../util/safe-fetch.ts";
import { readPdfBody, refusedMediaType, untilAborted } from "./pdf-body.ts";
import { checkAddresses, planHop } from "./pdf-hop.ts";

export type PdfFetchError =
  | "host_not_allowed"
  | "auth_required"
  | "fetch_failed"
  | "not_pdf"
  | "too_large"
  | "proxy_configured"
  | "internal_error";

/**
 * `host` is set only on a `host_not_allowed` for the requested URL's own host (hop 1), and only
 * when that host is non-empty.
 */
export type PdfFetchResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly error: PdfFetchError; readonly host?: string };

export interface PdfFetchDeps {
  readonly db: Database;
  /** The VERIFIED token label; every row's `source_id`. */
  readonly label: string;
  readonly hosts: readonly PdfHostEntry[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly lookup: (host: string, opts: { all: true }) => Promise<readonly { address: string }[]>;
  readonly fetch: (url: URL, init: RequestInit) => Promise<Response>;
  readonly now: () => number;
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly maxBytes?: number;
  /** `Nimbus/<version> (clip-pdf)`. */
  readonly userAgent: string;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_REDIRECTS = 5;

const PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];

/** Any proxy variable, upper or lower case, set and non-empty. Bun's `fetch` would honour it. */
export function proxyConfigured(env: Readonly<Record<string, string | undefined>>): boolean {
  return PROXY_VARS.some((name) =>
    [name, name.toLowerCase()].some((k) => {
      const v = env[k];
      return v !== undefined && v !== "";
    }),
  );
}

type Failure = { readonly ok: false; readonly error: PdfFetchError; readonly host?: string };

function fail(error: PdfFetchError): Failure {
  return { ok: false, error };
}

function cancelBody(res: Response): void {
  res.body?.cancel().catch(() => {});
}

/** Thrown out of the loop when the ledger append fails, so nothing is sent. */
class AppendFailed extends Error {}

export async function fetchPdf(rawUrl: string, deps: PdfFetchDeps): Promise<PdfFetchResult> {
  if (proxyConfigured(deps.env)) return fail("proxy_configured");
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return fail("fetch_failed");
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    return await runHops(url, deps, ac.signal);
  } catch (err) {
    return fail(err instanceof AppendFailed ? "internal_error" : "fetch_failed");
  } finally {
    clearTimeout(timer);
  }
}

function appendRow(
  deps: PdfFetchDeps,
  destination: string,
  hop: number,
  listed: boolean,
  status: "authorized" | "blocked",
): void {
  try {
    recordClipFetchEgress(deps.db, {
      label: deps.label,
      destination,
      hop,
      listed,
      status,
      now: deps.now(),
    });
  } catch {
    throw new AppendFailed();
  }
}

/**
 * A refused hop: its `blocked` row, then the error — with the host only on a hop-1
 * `host_not_allowed`, and never an empty one (`file:`, `mailto:` and `data:` have no host).
 */
function refuse(
  deps: PdfFetchDeps,
  hop: number,
  url: URL,
  host: string,
  listed: boolean,
  error: "host_not_allowed" | "fetch_failed",
): Failure {
  // A host-less URL (`file:`, `mailto:`) still gets a non-empty destination.
  appendRow(deps, url.host === "" ? url.protocol : url.host, hop, listed, "blocked");
  if (error === "host_not_allowed" && hop === 1 && host !== "") return { ok: false, error, host };
  return fail(error);
}

async function resolveAddresses(
  host: string,
  deps: PdfFetchDeps,
  signal: AbortSignal,
): Promise<readonly string[]> {
  if (isIP(host) !== 0) return [host];
  try {
    const answers = await untilAborted(deps.lookup(host, { all: true }), signal);
    return answers.map((a) => a.address);
  } catch {
    return [];
  }
}

type HopAuth =
  | { readonly ok: true; readonly listed: boolean }
  | { readonly ok: false; readonly result: PdfFetchResult };

async function authorizeHop(
  hop: number,
  url: URL,
  startListed: boolean,
  deps: PdfFetchDeps,
  signal: AbortSignal,
): Promise<HopAuth> {
  const plan = planHop(url, deps.hosts, startListed);
  if ("refuse" in plan) {
    return {
      ok: false,
      result: refuse(deps, hop, url, unbracketHost(url.hostname), false, plan.refuse),
    };
  }
  const addresses = await resolveAddresses(plan.host, deps, signal);
  if (addresses.length === 0) {
    return { ok: false, result: refuse(deps, hop, url, plan.host, plan.listed, "fetch_failed") };
  }
  if (checkAddresses(addresses, plan.listed) !== "ok") {
    return {
      ok: false,
      result: refuse(deps, hop, url, plan.host, plan.listed, "host_not_allowed"),
    };
  }
  appendRow(deps, plan.destination, hop, plan.listed, "authorized");
  return { ok: true, listed: plan.listed };
}

type HopOutcome =
  | { readonly kind: "redirect"; readonly nextUrl: URL }
  | { readonly kind: "done"; readonly result: PdfFetchResult };

async function handleHopResponse(
  res: Response,
  url: URL,
  signal: AbortSignal,
  maxBytes: number | undefined,
): Promise<HopOutcome> {
  const location = res.headers.get("location");
  if (res.status >= 300 && res.status < 400 && location !== null) {
    cancelBody(res);
    // An empty Location resolves to the current URL; following it would only re-request it.
    if (location.trim() === "") return { kind: "done", result: fail("fetch_failed") };
    try {
      return { kind: "redirect", nextUrl: new URL(location, url) };
    } catch {
      return { kind: "done", result: fail("fetch_failed") };
    }
  }
  if (res.status !== 200) {
    cancelBody(res);
    return {
      kind: "done",
      result: fail(res.status === 401 || res.status === 403 ? "auth_required" : "fetch_failed"),
    };
  }
  if (refusedMediaType(res.headers.get("content-type"))) {
    cancelBody(res);
    return { kind: "done", result: fail("not_pdf") };
  }
  return { kind: "done", result: await readPdfBody(res, signal, maxBytes) };
}

async function runHops(
  start: URL,
  deps: PdfFetchDeps,
  signal: AbortSignal,
): Promise<PdfFetchResult> {
  const maxHops = (deps.maxRedirects ?? DEFAULT_MAX_REDIRECTS) + 1;
  const headers = {
    accept: "application/pdf",
    "accept-encoding": "identity",
    "user-agent": deps.userAgent,
  };
  let url = start;
  let startListed = true;
  for (let hop = 1; hop <= maxHops; hop += 1) {
    const auth = await authorizeHop(hop, url, startListed, deps, signal);
    if (!auth.ok) return auth.result;
    if (hop === 1) startListed = auth.listed;

    const res = await untilAborted(
      deps.fetch(url, { method: "GET", redirect: "manual", headers, signal }),
      signal,
    );
    const outcome = await handleHopResponse(res, url, signal, deps.maxBytes);
    if (outcome.kind === "done") return outcome.result;
    url = outcome.nextUrl;
  }
  return fail("fetch_failed");
}
