/**
 * The `okta_access` service (Phase 12 Wave 4, I73): every six hours, who is assigned to which application and the day of
 * the last sign-in to it. It only reads. The lists come before the log, so an assignment that is first seen in a run has
 * every sign-in after that moment counted.
 */
import type { AccessReviewConfig } from "../config/access-review-toml.ts";
import type { StrictConfig } from "../config/strict-section.ts";
import { oktaOrgOrigin } from "../connectors/okta-org.ts";
import {
  type OktaFetch,
  type OktaOrg,
  oktaNetworkFetch,
  readOktaList,
} from "../connectors/okta-read.ts";
import { ErasedDuringRunError } from "../db/erasure-watch.ts";
import {
  RateLimitError,
  type Syncable,
  type SyncContext,
  type SyncResult,
  syncNoopResult,
  UnauthenticatedError,
} from "../sync/types.ts";
import { appsOf, assignmentOf } from "./answers.ts";
import { type LogReader, readUses } from "./log.ts";
import type { OktaAccessStore } from "./store.ts";
import { OKTA_ACCESS_SERVICE_ID, type OktaAccessRun } from "./types.ts";
import type { OktaAccessWatch } from "./watch.ts";

const HOUR_MS = 3_600_000;
export const OKTA_ACCESS_INTERVAL_MS = 6 * HOUR_MS;
/** A run that goes on where the last one was cut does not ask for the lists again. */
const APPS_KEEP_MS = HOUR_MS;
const APP_RETRY_MS = 5 * HOUR_MS;
export const OKTA_APPS_PER_RUN = 200;
export const OKTA_APPS_FOR_MS = 10 * 60_000;
export const OKTA_OFF_REASON = "[access_review] does not turn Okta on";
const CONFIG_REFUSED = "[access_review] in nimbus.toml is refused: ";

export function oktaAccessRefusal(config: StrictConfig<AccessReviewConfig>): string | null {
  if (config.kind === "error") return `${CONFIG_REFUSED}${config.message}`;
  return config.config.okta ? null : OKTA_OFF_REASON;
}

/** Whether a recorded pause is one of ours, so a restart may lift it. */
export const isOktaAccessRefusal = (reason: string | null | undefined): boolean =>
  reason === OKTA_OFF_REASON || reason?.startsWith(CONFIG_REFUSED) === true;

export interface OktaAccessSyncDeps {
  /** Read at every run, so an edit takes effect on the next one. */
  readonly config: () => StrictConfig<AccessReviewConfig>;
  readonly openStore: (signal: AbortSignal) => OktaAccessStore;
  /** The owner turned it off while the gateway runs: what was stored goes. */
  readonly erase: () => void;
  /** Called after a whole run. */
  readonly watch?: OktaAccessWatch;
  readonly fetch?: OktaFetch;
  readonly now?: () => number;
}

export type OktaAccessSyncable = Syncable & {
  /** Ends a run in flight. Later runs of this syncable write nothing. */
  readonly stop: () => Promise<void>;
};

const gapOf = (e: unknown): string => (e instanceof Error ? e.message : "it could not be read");

async function readApps({ org, store, now }: LogReader, run: OktaAccessRun): Promise<void> {
  if (run.appsAt !== null && now() - run.appsAt < APPS_KEEP_MS) return;
  try {
    const what = { path: "/api/v1/apps", name: "the list of applications" };
    const query = { filter: 'status eq "ACTIVE"', limit: "200" };
    const { judged, others } = appsOf(await readOktaList(org, what, query));
    store.saveApps(judged, others, now());
  } catch (e) {
    org.signal.throwIfAborted();
    store.appsFailed(gapOf(e));
    throw e;
  }
}

/** Why no more are asked in this run, or undefined. */
async function readAssignments(reader: LogReader, appId: string): Promise<Error | undefined> {
  const { org, store, now } = reader;
  store.attempt(appId, now());
  try {
    const path = `/api/v1/apps/${appId}/users`;
    const what = { path, name: "the assignments of an application" };
    const rows = await readOktaList(org, what, { limit: "500" });
    store.saveAssignments(appId, rows.map(assignmentOf), now());
    return undefined;
  } catch (e) {
    org.signal.throwIfAborted();
    store.assignmentsFailed(appId, gapOf(e));
    if (e instanceof RateLimitError) throw e;
    return e instanceof UnauthenticatedError ? e : undefined;
  }
}

/** Whether applications are left for a run that goes on, and what refused the rest. */
async function readAllAssignments(
  reader: LogReader,
): Promise<{ left: boolean; refused?: Error | undefined }> {
  const { store, now } = reader;
  const startedAt = now();
  const due = store.dueApps(startedAt - APP_RETRY_MS, OKTA_APPS_PER_RUN + 1);
  let read = 0;
  for (const appId of due.slice(0, OKTA_APPS_PER_RUN)) {
    if (now() - startedAt >= OKTA_APPS_FOR_MS) break;
    const refused = await readAssignments(reader, appId);
    if (refused !== undefined) return { left: false, refused };
    read += 1;
  }
  return { left: read < due.length };
}

async function readLog(reader: LogReader, run: OktaAccessRun): Promise<boolean> {
  try {
    return await readUses(reader, run);
  } catch (e) {
    reader.org.signal.throwIfAborted();
    reader.store.logFailed(gapOf(e));
    throw e;
  }
}

async function credentials(ctx: SyncContext): Promise<Pick<OktaOrg, "origin" | "token"> | null> {
  const url = (await ctx.getSharedSecret("okta", "org_url"))?.trim() ?? "";
  const token = (await ctx.getSharedSecret("okta", "token"))?.trim() ?? "";
  if (url === "" || token === "") return null;
  const origin = oktaOrgOrigin(url);
  if (origin === null) {
    throw new Error("okta: okta.org_url is not the bare https address of an Okta organisation");
  }
  return { origin, token };
}

export function createOktaAccessSyncable(options: OktaAccessSyncDeps): OktaAccessSyncable {
  const stopping = new AbortController();
  const { signal } = stopping;
  const now = options.now ?? Date.now;
  const fetch = options.fetch ?? oktaNetworkFetch;
  let running: Promise<unknown> = Promise.resolve();

  /** Whether another run should go on at once. */
  const run = async (ctx: SyncContext): Promise<boolean> => {
    const refusal = oktaAccessRefusal(options.config());
    if (refusal !== null) throw new Error(refusal);
    // Opened before the first wait: rows erased from here on do not come back.
    const store = options.openStore(signal);
    const own = await credentials(ctx);
    if (own === null) return false;
    const turn = () => ctx.rateLimiter.acquire("okta", 1, signal);
    const reader: LogReader = { org: { ...own, turn, fetch, signal }, store, now };
    const before = store.begin(own.origin);
    await readApps(reader, before);
    const { left, refused } = await readAllAssignments(reader);
    const cut = await readLog(reader, before);
    if (refused !== undefined) throw refused;
    if (!left && !cut) await options.watch?.(store, now());
    return left || cut;
  };

  const stop = async (): Promise<void> => {
    stopping.abort();
    await running;
  };

  return {
    serviceId: OKTA_ACCESS_SERVICE_ID,
    defaultIntervalMs: OKTA_ACCESS_INTERVAL_MS,
    initialSyncDepthDays: 1,
    preflight: () => {
      const refusal = oktaAccessRefusal(options.config());
      if (refusal === OKTA_OFF_REASON) options.erase();
      return refusal;
    },
    async sync(ctx, cursor): Promise<SyncResult> {
      const t0 = performance.now();
      let hasMore = false;
      if (!signal.aborted) {
        const current = run(ctx);
        running = current.catch(() => {});
        hasMore = await current.catch((e: unknown) => {
          if (!signal.aborted && !(e instanceof ErasedDuringRunError)) throw e;
          return false;
        });
      }
      return { ...syncNoopResult(cursor, t0), hasMore };
    },
    abortForRemoval: stop,
    stop,
  };
}
