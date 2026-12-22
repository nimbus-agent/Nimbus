// One request of a CI vendor's cost read (GitLab, Bitbucket, Jenkins): paced, a redirect off the
// configured host refused, a 429 handed to the limiter, the body read as JSON. What each status
// means for a month is the vendor's own (`*-cost-fetch.ts`).

import type { Provider } from "../sync/rate-limiter.ts";
import type { SyncContext } from "../sync/types.ts";
import { penaliseForRetryAfter } from "./retry-after.ts";
import { RedirectRefusedError } from "./same-origin-fetch.ts";

export type CostVendorReply =
  | { readonly kind: "body"; readonly body: unknown }
  /** A redirect off the configured host was refused before the credential was sent there. */
  | { readonly kind: "redirected" }
  /** 429: the shared limiter was penalised. */
  | { readonly kind: "limited" }
  /** Any other status that is not a success. */
  | { readonly kind: "status"; readonly status: number }
  /** A success whose body is not JSON. */
  | { readonly kind: "unreadable" };

export async function costVendorRequest(
  ctx: SyncContext,
  limiter: Provider,
  send: () => Promise<Response>,
): Promise<CostVendorReply> {
  await ctx.rateLimiter.acquire(limiter);
  let res: Response;
  try {
    res = await send();
  } catch (e) {
    if (e instanceof RedirectRefusedError) return { kind: "redirected" };
    throw e;
  }
  const text = await res.text();
  if (res.status === 429) {
    penaliseForRetryAfter(ctx, limiter, res);
    return { kind: "limited" };
  }
  if (!res.ok) return { kind: "status", status: res.status };
  try {
    return { kind: "body", body: JSON.parse(text) as unknown };
  } catch {
    return { kind: "unreadable" };
  }
}
