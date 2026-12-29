import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { classifyAddress } from "./ip-address.ts";

/** Strip surrounding brackets from a WHATWG-URL IPv6 hostname (`[::1]` -> `::1`). */
export function unbracketHost(host: string): string {
  return host.replace(/^\[|\]$/g, "");
}

/**
 * True for anything that is not a public address — `local`, `private`, or unparseable (which
 * {@link classifyAddress} classifies `local`, failing closed). See `util/ip-address.ts`.
 */
export function isPrivateAddress(addr: string): boolean {
  return classifyAddress(addr) !== "public";
}

export function assertSafeUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`unsafe url: malformed (${raw})`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`unsafe url: scheme ${url.protocol} not allowed (http/https only)`);
  }
  const host = unbracketHost(url.hostname);
  if (isIP(host) !== 0 && isPrivateAddress(host)) {
    throw new Error(`unsafe url: host ${host} is loopback/private`);
  }
  return url;
}

/**
 * Validate scheme + literal/resolved address, then fetch.
 *
 * KNOWN LIMITATION: `fetch()` performs its own DNS resolution at connect time, so a malicious
 * low-TTL DNS server could return a public IP to `lookup()` here and a private IP to `fetch()` —
 * a TOCTOU/DNS-rebind window. We do NOT fully close it: pinning the connection to the resolved IP
 * would break TLS cert validation for https in Bun's fetch. Residual risk is bounded because the
 * --http sink host is config-pinned and verify-share url fetch is a user-initiated read. Full
 * IP-pinning via a custom connector is a tracked hardening follow-up, not 8a.
 */
/**
 * Injectable DNS + fetch seam. Defaults to the real `node:dns` resolver and global `fetch`;
 * tests substitute fakes to exercise the resolve-then-fetch path without real network I/O.
 */
export interface SafeFetchDeps {
  readonly lookupFn?: typeof lookup;
  readonly fetchFn?: typeof fetch;
  /**
   * Runs after every address check and directly before the request, once per request (so once per
   * hop in {@link safeFetchFollowing}). A throw stops the request and reaches the caller as it is:
   * this is where a caller writes the ledger row without which nothing may leave. It never runs for
   * an address that was refused, nor once the request's signal is aborted. It returns `undefined`, not
   * `void`, so that an `async` one does not compile: nobody would wait for it.
   */
  readonly beforeRequest?: (url: URL) => undefined;
}

export async function safeFetch(
  raw: string,
  init?: RequestInit,
  deps?: SafeFetchDeps,
): Promise<Response> {
  const doLookup = deps?.lookupFn ?? lookup;
  const doFetch = deps?.fetchFn ?? fetch;
  const url = assertSafeUrl(raw);
  const host = unbracketHost(url.hostname);
  if (isIP(host) === 0) {
    const resolved = await doLookup(host, { all: true });
    for (const { address } of resolved) {
      if (isPrivateAddress(address)) {
        throw new Error(`unsafe url: ${url.hostname} resolves to private ${address}`);
      }
    }
  }
  // The lookup does not listen to the signal, and `fetch` sends nothing on an aborted one: without
  // this the hook would record a request that is never made.
  init?.signal?.throwIfAborted();
  deps?.beforeRequest?.(url);
  return doFetch(url, init);
}

const DEFAULT_MAX_HOPS = 5;

/**
 * Request headers permitted to survive an origin-crossing redirect hop — an ALLOW-LIST, not a
 * deny-list of known credential headers. WHATWG `fetch` itself strips only `Authorization`,
 * `Cookie` and `Proxy-Authorization` on such a crossing, but this codebase also sends
 * bearer-shaped credentials under repo-specific header names a deny-list would have to be told
 * about one by one: `PRIVATE-TOKEN` (GitLab), `Circle-Token` (CircleCI), `X-Api-Key`/`x-api-key`
 * (New Relic, Dependency-Track, the Anthropic provider), `x-auth-token` (Codemagic). An allow-list
 * fails SAFE when a caller adds a new credential header later — it is dropped by default rather
 * than forwarded until someone remembers to add it to a deny-list. Everything not named here is
 * dropped on a cross-origin hop; every header is kept unchanged on a same-origin hop.
 *
 * **`range` is allow-listed and `if-range` deliberately is NOT, and the two are coupled.** A
 * resumed byte-range request pairs `Range` with `If-Range` so the server can tell it the
 * representation changed (200 with the whole body) instead of splicing a fresh file's bytes onto a
 * stale prefix; dropping `If-Range` on a cross-origin hop while keeping `Range` turns that
 * safeguard off and makes a silently corrupt resume possible. Nothing in this repo issues a `Range`
 * request today, so there is no live corruption path — but `range` sitting in this list is exactly
 * what will let the next author assume resume already works. Adding `if-range` here is a behaviour
 * change, so it is NOT made pre-emptively: make it in the same change that first issues a `Range`,
 * and verify the pair survives together.
 */
const CROSS_ORIGIN_SAFE_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "user-agent",
  "range",
  "if-modified-since",
  "if-none-match",
  "content-type",
]);

/**
 * `safeFetch` with MANUAL redirect handling, so every hop is re-validated.
 *
 * `safeFetch` alone validates only the URL it is handed and then lets `fetch` follow redirects on
 * its own — so a 302 to `127.0.0.1` is followed unchecked. That matters more for a
 * provider-returned download URL, which is pinned to nothing, than for `share/`'s config-pinned
 * sink; and the most interesting loopback target here is this gateway's own HTTP API.
 * `redirect: "manual"` is forced on every hop's `safeFetch` call regardless of what `init.redirect`
 * requests — a caller-won `"follow"` would let the runtime follow internally, turn the first
 * response into an already-final 200, and skip validating every hop after it, which is exactly the
 * bug this function exists to fix.
 *
 * Taking over redirect handling also means taking over the ONE piece of header handling the
 * runtime was doing for us: on a cross-origin hop, only the allow-listed headers in
 * {@link CROSS_ORIGIN_SAFE_REQUEST_HEADERS} are forwarded and everything else — every credential
 * header included — is dropped; a same-origin hop forwards every header unchanged. This is not a
 * claim that every other aspect of `fetch`'s own redirect behaviour is reproduced: per spec, a 303
 * (and a 301/302 on POST) is supposed to turn into a bodyless GET on the next hop, and this
 * function does not do that — method and body are forwarded as given. That is inert for the
 * GET-only download callers this exists for today, but a future POST caller would (a) forward its
 * body to the redirect target across an origin and (b) throw "body already used" on hop 2 if the
 * body is a `ReadableStream` or `FormData`, each readable only once. Fix that when a POST caller
 * lands, not before.
 *
 * INHERITED BOUND: `safeFetch`'s DNS-rebind TOCTOU is not closed here either — see its doc comment.
 */
export async function safeFetchFollowing(
  raw: string,
  init: RequestInit,
  deps?: SafeFetchDeps & { readonly maxHops?: number },
): Promise<Response> {
  const maxHops = deps?.maxHops ?? DEFAULT_MAX_HOPS;
  let url = raw;
  let current: RequestInit = { ...init };

  for (let hop = 0; hop <= maxHops; hop += 1) {
    // Every hop, not just the first: assertSafeUrl + the DNS check run inside safeFetch. The
    // caller's own redirect preference never wins — see the docstring above.
    const res = await safeFetch(url, { ...current, redirect: "manual" }, deps);
    if (res.status < 300 || res.status >= 400) return res;

    const location = res.headers.get("location");
    if (location === null || location === "") return res;
    const next = new URL(location, url).toString();

    // Filter headers down to the allow-list when the origin changes — see
    // CROSS_ORIGIN_SAFE_REQUEST_HEADERS for why an allow-list rather than naming credential
    // headers one by one. This path is LIVE, not theoretical: a Drive `alt=media` download
    // carries a bearer to `www.googleapis.com` and is routinely 302'd to
    // `*.googleusercontent.com`. Forwarding the credential there would hand it to a host we never
    // authenticated to.
    if (new URL(next).origin !== new URL(url).origin) {
      const filtered = new Headers();
      for (const [name, value] of new Headers(current.headers)) {
        if (CROSS_ORIGIN_SAFE_REQUEST_HEADERS.has(name.toLowerCase())) {
          filtered.set(name, value);
        }
      }
      current = { ...current, headers: filtered };
    }
    url = next;
  }
  throw new Error(`unsafe url: too many redirects (>${maxHops})`);
}
