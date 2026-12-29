// The one way a monitoring server is asked: a GET that stays at its address, ends after 30 seconds and reads
// a limited answer. Every failure is a fixed text that starts with `what`: no address, answer or secret.

import { httpFailed, redirectRefused, tooLarge, unreachable } from "../../sync/request-failed.ts";
import {
  RateLimitError,
  retryAfterDateFromHeader,
  UnauthenticatedError,
} from "../../sync/types.ts";
import { readBodyCapped } from "../../util/read-body-capped.ts";
import { fetchSameOriginOnly, RedirectRefusedError } from "../same-origin-fetch.ts";

export type MonitoringFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type MonitoringAuth =
  | {
      readonly token: string | null;
      readonly username: string | null;
      readonly password: string | null;
    }
  /** The tool has headers of its own for its keys. */
  | { readonly headers: Readonly<Record<string, string>> };

export type MonitoringRequest = {
  readonly root: string;
  readonly path: string;
  readonly params: URLSearchParams;
  readonly auth: MonitoringAuth;
  readonly what: string;
  readonly fetchImpl?: MonitoringFetch | undefined;
};

export type MonitoringAnswer = {
  readonly status: number;
  /** Empty when a refusal was too large to read. */
  readonly text: string;
  /** The server's clock (its `Date` header), or null when it does not say. */
  readonly serverNowMs: number | null;
};

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;

export function monitoringAuthHeaders(auth: MonitoringAuth): Record<string, string> {
  if ("headers" in auth) return { ...auth.headers };
  if (auth.token !== null) return { Authorization: `Bearer ${auth.token}` };
  if (auth.username === null) return {};
  const pair = Buffer.from(`${auth.username}:${auth.password ?? ""}`, "utf8").toString("base64");
  return { Authorization: `Basic ${pair}` };
}

function clockOf(res: Response): number | null {
  const ms = Date.parse(res.headers.get("date") ?? "");
  return ms > 0 ? ms : null;
}

/** Throws for no answer, a redirect elsewhere, 429 and an answer that is too large; any other status is returned. */
export async function monitoringAnswer(input: MonitoringRequest): Promise<MonitoringAnswer> {
  const { what } = input;
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const query = input.params.size === 0 ? "" : `?${input.params.toString()}`;
  let res: Response;
  let bytes: Uint8Array | null;
  try {
    res = await fetchSameOriginOnly(
      `${input.root}${input.path}${query}`,
      { headers: { ...monitoringAuthHeaders(input.auth), Accept: "application/json" }, signal },
      input.fetchImpl,
    );
    bytes = await readBodyCapped(res, MAX_ANSWER_BYTES, signal);
  } catch (err) {
    throw err instanceof RedirectRefusedError ? redirectRefused(what) : unreachable(what);
  }
  if (res.status === 429) {
    throw new RateLimitError(
      retryAfterDateFromHeader(res.headers.get("retry-after"), 60),
      `${what}: rate limited (429)`,
    );
  }
  if (res.ok && bytes === null) throw tooLarge(what);
  return {
    status: res.status,
    text: bytes === null ? "" : new TextDecoder().decode(bytes),
    serverNowMs: clockOf(res),
  };
}

/** The text of a good answer. 401 and 403 are "signed out"; every other status fails with its number. */
export async function monitoringGet(input: MonitoringRequest): Promise<string> {
  const { status, text } = await monitoringAnswer(input);
  if (status === 401 || status === 403) {
    throw new UnauthenticatedError(`${input.what}: HTTP ${String(status)}`);
  }
  if (status < 200 || status > 299) throw httpFailed(input.what, status);
  return text;
}
