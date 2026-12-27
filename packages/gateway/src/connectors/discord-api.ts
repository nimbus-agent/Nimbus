/** One Discord request that answers a list: its rate limit, and how each failure is reported. */

import {
  httpFailed,
  notJson,
  redirectRefused,
  unexpectedAnswer,
  unreachable,
} from "../sync/request-failed.ts";
import {
  RateLimitError,
  retryAfterDateFromHeader,
  type SyncContext,
  SyncRequestFailedError,
} from "../sync/types.ts";
import { fetchSameOriginOnly, RedirectRefusedError } from "./same-origin-fetch.ts";
import { asRecord } from "./unknown-record.ts";

const DISCORD_API = "https://discord.com/api/v10";
const REQUEST_TIMEOUT_MS = 30_000;
/** A rate limit up to this long is waited for inside the run; a longer one ends it. */
const SHORT_WAIT_MS = 5000;
const DEFAULT_WAIT_SECONDS = 60;

export type DiscordList =
  | { readonly kind: "list"; readonly list: readonly unknown[] }
  /** 403 or 404: the bot may not read it, or it is gone. */
  | { readonly kind: "refused"; readonly status: number }
  | { readonly kind: "failed"; readonly error: SyncRequestFailedError };

/** What one run has asked for and received. */
export type DiscordUsage = { apiCalls: number; bytesTransferred: number };

type Answer = { readonly res: Response; readonly text: string };

async function ask(
  ctx: SyncContext,
  token: string,
  path: string,
  what: string,
  usage: DiscordUsage,
): Promise<Answer | SyncRequestFailedError> {
  await ctx.rateLimiter.acquire("discord");
  usage.apiCalls += 1;
  try {
    const res = await fetchSameOriginOnly(`${DISCORD_API}${path}`, {
      headers: {
        Authorization: `Bot ${token}`,
        "User-Agent": "NimbusGateway (https://github.com/nimbus-dev/nimbus)",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    usage.bytesTransferred += text.length;
    return { res, text };
  } catch (err) {
    return err instanceof RedirectRefusedError ? redirectRefused(what) : unreachable(what);
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Discord names the wait in the body, in seconds with a fraction; the header rounds it up. */
function waitMs({ res, text }: Answer): number {
  const named = Number.parseFloat(String(asRecord(parsed(text))?.["retry_after"]));
  if (Number.isFinite(named) && named > 0) return Math.ceil(named * 1000);
  const header = res.headers.get("retry-after")?.trim() ?? "";
  const seconds = Number(header === "" ? Number.NaN : header);
  const ms = Number.isFinite(seconds)
    ? Math.ceil(seconds * 1000)
    : retryAfterDateFromHeader(header, DEFAULT_WAIT_SECONDS).getTime() - Date.now();
  return ms > 0 ? ms : DEFAULT_WAIT_SECONDS * 1000;
}

/**
 * `what` starts the failure text the owner reads. A refused token throws, whatever was asked for:
 * no other request of the run can succeed.
 */
export async function discordList(
  ctx: SyncContext,
  token: string,
  path: string,
  what: string,
  usage: DiscordUsage,
): Promise<DiscordList> {
  let answer = await ask(ctx, token, path, what, usage);
  for (let retried = false; ; retried = true) {
    if (answer instanceof SyncRequestFailedError) return { kind: "failed", error: answer };
    if (answer.res.status !== 429) break;
    const ms = waitMs(answer);
    // The next `acquire` waits this out.
    ctx.rateLimiter.penalise("discord", ms);
    if (retried || ms > SHORT_WAIT_MS) {
      throw new RateLimitError(new Date(Date.now() + ms), "Discord sync: rate limited");
    }
    answer = await ask(ctx, token, path, what, usage);
  }
  const { res, text } = answer;
  if (res.status === 401) throw httpFailed(what, res.status);
  if (res.status === 403 || res.status === 404) {
    return { kind: "refused", status: res.status };
  }
  if (!res.ok) return { kind: "failed", error: httpFailed(what, res.status) };
  const body = parsed(text);
  if (body === undefined) return { kind: "failed", error: notJson(what) };
  if (!Array.isArray(body)) return { kind: "failed", error: unexpectedAnswer(what) };
  return { kind: "list", list: body };
}
