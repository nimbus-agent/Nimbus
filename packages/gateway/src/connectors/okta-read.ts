/**
 * The one way Nimbus asks Okta's API anything outside its MCP server: a GET with the stored token, to one origin and
 * one path. A redirect is not followed, a next page elsewhere is refused, and an error holds a status and no answer.
 */
import { RateLimitError, retryAfterDateFromHeader, UnauthenticatedError } from "../sync/types.ts";
import { nextPageUrl } from "./link-header.ts";

const REQUEST_TIMEOUT_MS = 60_000;
const NAMES_A_NEXT_PAGE = /\brel\s*=\s*"?next\b/i;

export type OktaFetch = (url: string, init: RequestInit) => Promise<Response>;

/** The real network; tests give their own. */
export const oktaNetworkFetch: OktaFetch = (url, init) => globalThis.fetch(url, init);

export interface OktaOrg {
  readonly origin: string;
  readonly token: string;
  /** Waits for a turn under Okta's request limit. */
  readonly turn: () => Promise<void>;
  readonly fetch: OktaFetch;
  readonly signal: AbortSignal;
}

/** What is read: its path, and what an error calls it. */
export interface OktaResource {
  readonly path: string;
  readonly name: string;
}

export interface OktaPage {
  readonly rows: readonly unknown[];
  /** Null on the last page. */
  readonly next: string | null;
  readonly bytes: number;
}

export async function oktaRequest(org: OktaOrg, url: string): Promise<Response> {
  await org.turn();
  return org.fetch(url, {
    headers: { Authorization: `SSWS ${org.token}`, Accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.any([org.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  });
}

/** `address` when it is a page of `path` in this org, else null: the token goes nowhere else. */
export function oktaPageAddress(
  address: string | null,
  origin: string,
  path: string,
): string | null {
  if (address === null || !URL.canParse(address)) return null;
  const u = new URL(address);
  const bare = u.username === "" && u.password === "";
  return bare && u.origin === origin && u.pathname === path ? u.href : null;
}

/** Okta says when its limit resets as an epoch second. */
function resetOf(res: Response): Date {
  const at = Number(res.headers.get("x-rate-limit-reset")) * 1000;
  const inAnHour = at > Date.now() && at < Date.now() + 3_600_000;
  return inAnHour ? new Date(at) : retryAfterDateFromHeader(res.headers.get("retry-after"), 60);
}

function failureOf({ status }: Response, name: string, reset: () => Date): Error {
  if (status === 401 || status === 403) {
    return new UnauthenticatedError(`okta: ${name} was refused (HTTP ${String(status)})`);
  }
  if (status === 429) return new RateLimitError(reset(), "okta: rate limited");
  return new Error(`okta: ${name} could not be read (HTTP ${String(status)})`);
}

function nextOf(res: Response, origin: string, { path, name }: OktaResource): string | null {
  const link = res.headers.get("link");
  const next = oktaPageAddress(nextPageUrl(link), origin, path);
  if (next === null && NAMES_A_NEXT_PAGE.test(link ?? "")) {
    throw new Error(`okta: ${name} names no next page of its own`);
  }
  return next;
}

export async function oktaPageOf(
  res: Response,
  origin: string,
  what: OktaResource,
): Promise<OktaPage> {
  if (!res.ok) {
    await res.body?.cancel();
    throw failureOf(res, what.name, () => resetOf(res));
  }
  const body = await res.text();
  let rows: unknown;
  try {
    rows = JSON.parse(body);
  } catch {
    rows = undefined;
  }
  if (!Array.isArray(rows)) throw new Error(`okta: ${what.name} answer could not be read`);
  return { rows, next: nextOf(res, origin, what), bytes: body.length };
}

/** Every page of a list, or an error: a list that was cut short is never taken for the whole. */
export async function readOktaList(
  org: OktaOrg,
  what: OktaResource,
  query: Readonly<Record<string, string>>,
): Promise<unknown[]> {
  const rows: unknown[] = [];
  let url: string | null = `${org.origin}${what.path}?${new URLSearchParams(query).toString()}`;
  while (url !== null) {
    const page: OktaPage = await oktaPageOf(await oktaRequest(org, url), org.origin, what);
    for (const row of page.rows) rows.push(row);
    url = page.next;
  }
  return rows;
}
