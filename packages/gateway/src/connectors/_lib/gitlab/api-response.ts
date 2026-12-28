import { type SyncContext, UnauthenticatedError } from "../../../sync/types.ts";

/**
 * Throws for a GitLab answer the periodic sync cannot use: a 401 is the credential (the connector turns
 * `unauthenticated`), a 429 also penalises the shared limiter, anything else fails this sync so its cursor
 * does not move. `label` names the request; the message never holds a URL or a header.
 */
export function throwForGitlabStatus(
  ctx: SyncContext,
  label: string,
  res: Response,
  text: string,
): void {
  if (res.ok) return;
  if (res.status === 401) {
    throw new UnauthenticatedError(`${label}: unauthorized (401)`);
  }
  if (res.status === 429) {
    const ra = res.headers.get("retry-after");
    const sec = ra === null ? 60 : Number.parseInt(ra, 10);
    ctx.rateLimiter.penalise("gitlab", Number.isFinite(sec) && sec > 0 ? sec * 1000 : 60_000);
  }
  throw new Error(`${label} ${String(res.status)}: ${text.slice(0, 200)}`);
}
