/**
 * The one door to Azure DevOps. Only `https://dev.azure.com`, and no redirect is followed: a dead token is
 * answered with a redirect to a sign-in page, not with a 401, so a redirect means "sign in again".
 */

import {
  addressRefused,
  httpFailed,
  notJson,
  tooLarge,
  unexpectedAnswer,
  unreachable,
} from "../../sync/request-failed.ts";
import { RateLimitError, UnauthenticatedError } from "../../sync/types.ts";
import { readBodyCapped } from "../../util/read-body-capped.ts";
import { asRecord } from "../unknown-record.ts";
import { ADO_ORIGIN, isPlainPathPart } from "./org.ts";

const API_VERSION = "7.1";
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_WAIT_MS = 60_000;

export type AdoFetch = (url: string, init: RequestInit) => Promise<Response>;

export type AdoCreds = { readonly org: string; readonly token: string };

export type AdoRequest = {
  /** The parts of the path behind the organization, not encoded. */
  readonly path: readonly string[];
  readonly query?: Readonly<Record<string, string>>;
  /** With a body the request is a POST. */
  readonly body?: unknown;
  readonly apiVersion?: string;
};

export type AdoRequestOptions = {
  /** Names the request in a failure's message; a literal. */
  readonly what: string;
  readonly now: () => number;
  readonly fetch?: AdoFetch | undefined;
  readonly signal?: AbortSignal | undefined;
};

export type AdoAnswer = {
  readonly data: Record<string, unknown>;
  /** The mark of the next page, for the lists that send it as a header. */
  readonly continuationToken: string | null;
  /** Azure DevOps answered, and asks for no further request before this time. */
  readonly waitUntil: Date | null;
};

/** The token is good, but its rights do not cover what was asked. */
export class AdoNotAllowed extends Error {
  constructor(what: string) {
    super(`${what}: the token may not read this`);
    this.name = "AdoNotAllowed";
  }
}

/** Whether a request failed with this status: a failure's text is built from the two and nothing else. */
export function isHttpFailure(err: unknown, what: string, status: number): boolean {
  return err instanceof Error && err.message === httpFailed(what, status).message;
}

export function isUnreachable(err: unknown, what: string): boolean {
  return err instanceof Error && err.message === unreachable(what).message;
}

function seconds(raw: string | null): number {
  const n = raw === null ? 0 : Number(raw);
  return Number.isFinite(n) && n > 0 ? n * 1000 : 0;
}

function retryAfterMs(raw: string | null, now: number): number {
  const plain = seconds(raw);
  const date = plain > 0 || raw === null ? Number.NaN : Date.parse(raw);
  return Number.isNaN(date) ? plain : Math.max(0, date - now);
}

function waitMs(headers: Headers, now: number): number {
  return Math.max(
    retryAfterMs(headers.get("retry-after"), now),
    seconds(headers.get("x-ratelimit-delay")),
  );
}

/** Turns every answer that is not a good one into the error the scheduler knows. */
function refuse(res: Response, what: string, now: number): void {
  const { status } = res;
  if ((status >= 300 && status < 400) || status === 401 || status === 203) {
    throw new UnauthenticatedError(
      "Azure DevOps asked for a new sign-in: the token expired or was revoked",
    );
  }
  if (status === 403) throw new AdoNotAllowed(what);
  const wait = waitMs(res.headers, now);
  if (status === 429 || (status === 503 && wait > 0)) {
    throw new RateLimitError(new Date(now + (wait || DEFAULT_WAIT_MS)));
  }
  if (!res.ok) throw httpFailed(what, status);
}

function addressOf(creds: AdoCreds, req: AdoRequest, what: string): string {
  const parts = [creds.org, ...req.path];
  if (!parts.every(isPlainPathPart)) throw addressRefused(what);
  const query = new URLSearchParams({
    ...req.query,
    "api-version": req.apiVersion ?? API_VERSION,
  });
  return `${ADO_ORIGIN}/${parts.map(encodeURIComponent).join("/")}?${query.toString()}`;
}

/** Azure DevOps takes a token as the password of an empty user name. */
function basicAuth(token: string): string {
  const pair = Buffer.from(`:${token}`).toString("base64");
  return `Basic ${pair}`;
}

function initOf(creds: AdoCreds, req: AdoRequest, signal: AbortSignal): RequestInit {
  const sent = req.body !== undefined;
  return {
    method: sent ? "POST" : "GET",
    redirect: "manual",
    signal,
    headers: {
      accept: "application/json",
      ...(creds.token === "" ? {} : { authorization: basicAuth(creds.token) }),
      ...(sent ? { "content-type": "application/json" } : {}),
    },
    ...(sent ? { body: JSON.stringify(req.body) } : {}),
  };
}

function parsed(text: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw notJson(what);
  }
  const data = asRecord(value);
  if (data === undefined) throw unexpectedAnswer(what);
  return data;
}

export async function adoRequest(
  creds: AdoCreds,
  req: AdoRequest,
  options: AdoRequestOptions,
): Promise<AdoAnswer> {
  const { what } = options;
  const address = addressOf(creds, req, what);
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal =
    options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  let res: Response;
  let body: Uint8Array | null;
  try {
    res = await (options.fetch ?? fetch)(address, initOf(creds, req, signal));
    refuse(res, what, options.now());
    body = await readBodyCapped(res, MAX_BODY_BYTES, signal);
  } catch (err) {
    throw failureOf(err, options);
  }
  if (body === null) throw tooLarge(what);
  const data = parsed(new TextDecoder().decode(body), what);
  const now = options.now();
  const wait = waitMs(res.headers, now);
  return {
    data,
    continuationToken: res.headers.get("x-ms-continuationtoken"),
    waitUntil: wait > 0 ? new Date(now + wait) : null,
  };
}

/** A network error's own text can name the address, so it is not passed on; the caller's own stop is. */
function failureOf(err: unknown, options: AdoRequestOptions): unknown {
  if (options.signal?.aborted === true) return options.signal.reason;
  const ours =
    err instanceof UnauthenticatedError ||
    err instanceof RateLimitError ||
    err instanceof AdoNotAllowed ||
    (err instanceof Error && err.name === "SyncRequestFailedError");
  return ours ? err : unreachable(options.what);
}

/** One request with the sign-in, the rate limit and the clock already bound. */
export type AdoAsk = (what: string, req: AdoRequest) => Promise<AdoAnswer>;
