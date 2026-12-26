// The access token of a connector the owner signed in to with OAuth, or null when there is none.

import { requireAccessToken } from "../sync/request-failed.ts";
import type { SyncContext } from "../sync/types.ts";

/**
 * Null without a stored sign-in: the sync then does nothing. With one, a token that cannot be had
 * (a refused refresh) or is empty fails the run.
 */
export async function oauthAccessToken(ctx: SyncContext, what: string): Promise<string | null> {
  const raw = await ctx.getSecret("oauth");
  if (raw === null || raw === "") {
    return null;
  }
  return requireAccessToken(what, () => ctx.accessToken());
}
