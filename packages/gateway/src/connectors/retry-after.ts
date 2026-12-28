// What a 429 does to the shared rate limiter when the vendor's `Retry-After` is read in seconds.

import type { Provider } from "../sync/rate-limiter.ts";
import type { SyncContext } from "../sync/types.ts";

/** Penalises `limiter` for the header's seconds, or for 60 s without a usable value. */
export function penaliseForRetryAfter(ctx: SyncContext, limiter: Provider, res: Response): void {
  const sec = Number.parseInt(res.headers.get("retry-after") ?? "60", 10);
  ctx.rateLimiter.penalise(limiter, Number.isFinite(sec) && sec > 0 ? sec * 1000 : 60_000);
}
