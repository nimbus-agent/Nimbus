import { safeBase } from "./safe-base-url.ts";

export const GITLAB_DEFAULT_API_BASE = "https://gitlab.com/api/v4";

/** Fixed text: the stored value came from the Vault and this reaches logs and IPC, so it is never echoed. */
export const GITLAB_API_BASE_RULE =
  "the GitLab API base URL must be https (http only to this machine) and carry no user, query or fragment";

/**
 * The REST root the GitLab token may be sent to: gitlab.com when no base is stored, the stored base
 * (no trailing slash) when it is usable, else `null`. The caller must then make no request, and must
 * not fall back to gitlab.com, because the token belongs to the stored instance.
 *
 * Every reader of `gitlab.api_base` that sends the token uses this, not only `connector auth`:
 * bases stored before that check existed, or with `nimbus vault set`, were never validated. The
 * connector itself accepts plain http, so the gateway is where the rule is enforced.
 */
export function resolveGitlabApiBase(raw: string | null): string | null {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") return GITLAB_DEFAULT_API_BASE;
  return safeBase(trimmed)?.root ?? null;
}
