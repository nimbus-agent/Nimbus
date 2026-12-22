// The changed-file pass of the forges that have no instance scoping (GitLab, Bitbucket): which page
// of a pull request to request is the connector's, what a 429, a bad page or a failure means is one
// rule. GitHub's pass has its own rules (`github-side-passes.ts`).

import type { ChangedFileRow } from "../prfiles/pr-changed-file-store.ts";
import { runPrFilePass } from "../prfiles/pr-file-fetch.ts";
import { RateLimitError, retryAfterDateFromHeader, type SyncContext } from "../sync/types.ts";

export type ForgePrFilePass = {
  readonly service: "gitlab" | "bitbucket";
  /** Sits between the repository and the number in an item's external id. */
  readonly separator: "!" | "#";
  readonly nowMs: number;
  readonly rateLimitedMessage: string;
  /** `null` when the page could not be requested at all: it is then read again next tick. */
  request(repoFull: string, num: number, page: number): Promise<Response | null>;
  map(parsed: unknown): { rows: readonly ChangedFileRow[]; hasMore: boolean };
};

/**
 * A rate limit penalises the limiter and propagates; anything else warns. Neither GitLab nor
 * Bitbucket maps a status to a credential failure, so a 401 is just a page that could not be read.
 */
export async function runForgePrFilePassBestEffort(
  ctx: SyncContext,
  pass: ForgePrFilePass,
): Promise<void> {
  try {
    await runPrFilePass(ctx, {
      service: pass.service,
      nowMs: pass.nowMs,
      // These rows carry no GitHub-instance concept; the selector refuses this for github.
      scope: { anyOrigin: true },
      fetchPage: async (c, page) => {
        // The LAST separator: a GitLab group path may itself contain slashes.
        const cut = c.externalId.lastIndexOf(pass.separator);
        if (cut < 0) return null;
        const num = Number(c.externalId.slice(cut + 1));
        if (!Number.isFinite(num)) return null;
        const res = await pass.request(c.repoFull, num, page);
        if (res === null) return null;
        if (res.status === 429) {
          const retryAt = retryAfterDateFromHeader(res.headers.get("retry-after"), 60);
          ctx.rateLimiter.penalise(pass.service, Math.max(1000, retryAt.getTime() - Date.now()));
          throw new RateLimitError(retryAt, pass.rateLimitedMessage);
        }
        if (!res.ok) {
          return null;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(await res.text()) as unknown;
        } catch {
          return null;
        }
        return pass.map(parsed);
      },
    });
  } catch (err) {
    if (err instanceof RateLimitError) throw err; // honor backoff
    ctx.logger.warn(
      { service: pass.service, err: String(err) },
      "PR changed-file pass failed (non-fatal)",
    );
  }
}
