// What the Jira sync modules share: the service id, the vault pair and the small value rules.

import type { SyncContext } from "../../sync/types.ts";
import { normalizeAtlassianSiteBaseUrl } from "../atlassian-api-sync-helpers.ts";

export const SERVICE_ID = "jira";

export type JiraVaultCreds = { token: string; email: string; baseUrl: string };

export async function loadJiraVaultCreds(ctx: SyncContext): Promise<JiraVaultCreds | null> {
  const token = await ctx.getSecret("api_token");
  const email = await ctx.getSecret("email");
  const baseRaw = await ctx.getSecret("base_url");
  if (
    token === null ||
    token === "" ||
    email === null ||
    email === "" ||
    baseRaw === null ||
    baseRaw === ""
  ) {
    return null;
  }
  const baseUrl = normalizeAtlassianSiteBaseUrl(baseRaw);
  if (baseUrl === "") {
    return null;
  }
  return { token, email, baseUrl };
}
