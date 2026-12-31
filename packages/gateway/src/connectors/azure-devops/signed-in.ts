/** The stored sign-in: an organization, a token for it, and who the token belongs to. */

import type { SyncContext } from "../../sync/types.ts";
import type { AdoCreds } from "./request.ts";

export type SignedIn = AdoCreds & { readonly userId: string };

export const accountOf = ({ userId, org }: SignedIn): string => `${userId}@${org}`;

/**
 * Null while there is no complete sign-in. One in progress deletes the token first and stores the new one last, so the
 * same token before and after the other two values means that they belong to it: a token never goes to another
 * organization's address.
 */
export async function readSignIn(ctx: Pick<SyncContext, "getSecret">): Promise<SignedIn | null> {
  const token = await ctx.getSecret("token");
  const org = await ctx.getSecret("org");
  const userId = await ctx.getSecret("user_id");
  if (!org || !token || !userId || (await ctx.getSecret("token")) !== token) return null;
  return { org, token, userId };
}
