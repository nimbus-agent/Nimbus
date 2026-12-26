// A GCP sync that is one `gcloud ... list --format json` call: the whole list comes back as one
// JSON array, so there is a single page, capped. A failed or unreadable call fails the run.

import type { Provider } from "../../sync/rate-limiter.ts";
import { gcloudFailed } from "../../sync/request-failed.ts";
import type { SyncContext, SyncResult } from "../../sync/types.ts";
import { runSinglePassCliShellSync, type SyncUpsertRow } from "./cli-shell-sync.ts";

function arrayPage(text: string, cap: number): unknown[] {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.slice(0, cap) : [];
  } catch {
    return [];
  }
}

export interface GcloudListSpec<C> {
  readonly serviceId: Provider;
  /** What a failed or unreadable call is called in the connector's status: a literal. */
  readonly what: string;
  readonly ensureRunning: () => Promise<void>;
  readonly loadCreds: () => Promise<C | null>;
  readonly pass1Cursor: () => string;
  /** How many entries of the array are kept. */
  readonly maxItems: number;
  readonly list: (creds: C) => Promise<{ ok: boolean; text: string }>;
  /** The warning logged when the call fails. */
  readonly failureMessage: string;
  readonly map: (raw: unknown, creds: C, now: number) => SyncUpsertRow | null;
}

export function runGcloudListSync<C>(
  ctx: SyncContext,
  cursor: string | null,
  spec: GcloudListSpec<C>,
): Promise<SyncResult> {
  return runSinglePassCliShellSync(ctx, cursor, {
    what: spec.what,
    failure: () => gcloudFailed(spec.what),
    ensureRunning: spec.ensureRunning,
    loadCreds: spec.loadCreds,
    pass1Cursor: spec.pass1Cursor,
    maxPages: 1,
    runCliPage: async (creds) => {
      await ctx.rateLimiter.acquire(spec.serviceId);
      const res = await spec.list(creds);
      if (!res.ok) {
        ctx.logger.warn({ serviceId: spec.serviceId }, spec.failureMessage);
      }
      return { ok: res.ok, text: res.text };
    },
    parsePage: (text) => ({ items: arrayPage(text, spec.maxItems), hasMore: false }),
    map: spec.map,
  });
}
