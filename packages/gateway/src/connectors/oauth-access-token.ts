// The access token of a connector the owner signed in to with OAuth, or null when there is none.

import type { SyncContext } from "../sync/types.ts";

/**
 * Null without a stored sign-in, when a token cannot be had (an expired grant, a refused refresh)
 * or when it is empty: the sync then does nothing.
 */
export async function oauthAccessToken(ctx: SyncContext): Promise<string | null> {
  const raw = await ctx.getSecret("oauth");
  if (raw === null || raw === "") {
    return null;
  }
  let token: string;
  try {
    token = await ctx.accessToken();
  } catch {
    return null;
  }
  return token === "" ? null : token;
}
