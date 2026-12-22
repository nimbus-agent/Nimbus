// The Bitbucket Cloud API as the scheduled sync reads it: the root, and one paced, authenticated
// JSON GET.

import type { SyncContext } from "../../sync/types.ts";

export const SERVICE_ID = "bitbucket";
export const API_ROOT = "https://api.bitbucket.org/2.0";

/** A 429 penalises the limiter for the server's `Retry-After` (60 s without a usable one). */
function penaliseOnRateLimit(ctx: SyncContext, res: Response, text: string): void {
  if (res.status === 429) {
    const ra = res.headers.get("retry-after");
    let sec: number;
    if (ra === null) {
      sec = 60;
    } else {
      sec = Number.parseInt(ra, 10);
    }
    const ms = Number.isFinite(sec) && sec > 0 ? sec * 1000 : 60_000;
    ctx.rateLimiter.penalise("bitbucket", ms);
    throw new Error(`Bitbucket 429: ${text.slice(0, 200)}`);
  }
}

/** `onBytes` is told the size of every body read, a refused one included. */
export async function fetchBitbucketJson(
  ctx: SyncContext,
  auth: string,
  url: string,
  onBytes: (bytes: number) => void,
): Promise<unknown> {
  await ctx.rateLimiter.acquire("bitbucket");
  const res = await fetch(url, {
    headers: { Authorization: auth, Accept: "application/json" },
  });
  const text = await res.text();
  onBytes(text.length);
  penaliseOnRateLimit(ctx, res, text);
  if (!res.ok) {
    throw new Error(`Bitbucket ${String(res.status)}: ${text.slice(0, 200)}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("Bitbucket: invalid JSON");
  }
}
