/** One request to monday.com's GraphQL API, and what each failure means for a sync. */

import { RateLimitError, UnauthenticatedError } from "../../sync/types.ts";
import { fetchSameOriginOnly } from "../same-origin-fetch.ts";
import { asRecord, extractRecords, numberField, stringField } from "../unknown-record.ts";

const ENDPOINT = "https://api.monday.com/v2";
const API_VERSION = "2026-10";
const TIMEOUT_MS = 30_000;
const MAX_REASON = 200;

export type MondayFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** A reply that is a failure. The message quotes monday, so it never leaves this connector. */
export class MondayFailure extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
/** A query asked for more than one call may cost: ask for less. */
export class MondayTooComplex extends MondayFailure {}
/** A page position that monday no longer honours (it keeps one for an hour). */
export class MondayCursorExpired extends MondayFailure {}
/** Any other reply that is a failure. */
export class MondayRefused extends MondayFailure {}
/** The account's calls for the day are used up, by Nimbus or by anyone else on the account. */
export class MondayDailyLimit extends RateLimitError {}

export function nextUtcMidnight(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

type Failure = { readonly text: string; readonly retryInSeconds: number | undefined };

/** monday's own words for a failed reply, and the wait it names, if any. */
function failureOf(body: Record<string, unknown> | undefined, res: Response): Failure {
  const errors = extractRecords(body, "errors");
  const lines = errors.map((e) => {
    const code = stringField(asRecord(e["extensions"]) ?? {}, "code");
    const message = stringField(e, "message") ?? "unknown error";
    return code === undefined ? message : `${message} (${code})`;
  });
  for (const key of ["error_code", "error_message"]) {
    const text = body === undefined ? undefined : stringField(body, key);
    if (text !== undefined) lines.push(text);
  }
  const header = Number(res.headers.get("retry-after") ?? "");
  const named = [
    ...errors.map((e) => numberField(asRecord(e["extensions"]) ?? {}, "retry_in_seconds")),
    body === undefined ? undefined : numberField(body, "retry_in_seconds"),
    header,
  ].find((s) => s !== undefined && s > 0);
  return { text: lines.join("; ") || "no reason given", retryInSeconds: named };
}

function thrownFor(status: number, failure: Failure, nowMs: number): Error {
  const reason = `monday.com ${String(status)}: ${failure.text.slice(0, MAX_REASON)}`;
  if (failure.text.includes("DAILY_LIMIT_EXCEEDED")) {
    return new MondayDailyLimit(
      new Date(nextUtcMidnight(nowMs)),
      "monday.com: the account's daily call limit is used up; it resets at midnight UTC",
    );
  }
  if (/max(imum)? ?complexity|too complex/i.test(failure.text)) {
    return new MondayTooComplex(reason, status);
  }
  if (
    status === 429 ||
    failure.retryInSeconds !== undefined ||
    /rate.?limit|complexity.?budget|concurrency|ComplexityException/i.test(failure.text)
  ) {
    const wait = failure.retryInSeconds ?? 60;
    return new RateLimitError(new Date(nowMs + wait * 1000), reason);
  }
  if (/cursor/i.test(failure.text)) return new MondayCursorExpired(reason, status);
  if (status === 401) return new UnauthenticatedError("monday.com refused the API token");
  return new MondayRefused(reason, status);
}

export type MondayReply = {
  readonly data: Record<string, unknown>;
  readonly bytes: number;
};

/**
 * Sends one query. A reply with `errors` is a failure whatever its status and partial data. The
 * token never follows a redirect, and is cut from anything monday sends back before it is quoted.
 */
export async function mondayQuery(
  token: string,
  query: string,
  variables: Readonly<Record<string, unknown>>,
  options: {
    readonly fetch?: MondayFetch | undefined;
    readonly now?: number;
    readonly timeoutMs?: number;
  } = {},
): Promise<MondayReply> {
  const res = await fetchSameOriginOnly(
    ENDPOINT,
    {
      method: "POST",
      headers: {
        Authorization: token,
        "API-Version": API_VERSION,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    },
    options.fetch,
  );
  const text = (await res.text()).split(token).join("[redacted]");
  let body: Record<string, unknown> | undefined;
  try {
    body = asRecord(JSON.parse(text) as unknown);
  } catch {
    body = undefined;
  }
  const data = asRecord(body?.["data"]);
  if (!res.ok || extractRecords(body, "errors").length > 0 || data === undefined) {
    throw thrownFor(res.status, failureOf(body, res), options.now ?? Date.now());
  }
  return { data, bytes: text.length };
}
