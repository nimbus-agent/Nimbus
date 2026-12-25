/**
 * The `aws_access` service (Phase 12 Wave 4, I72): every six hours, what IAM grants in the account of
 * the stored credential, and when each grant was last used. It only reads. A part that fails keeps
 * what was stored before, with its date, and says why.
 */
import { setTimeout as delay } from "node:timers/promises";
import type { AccessReviewConfig } from "../config/access-review-toml.ts";
import type { StrictConfig } from "../config/strict-section.ts";
import { awsCredentialsExtra } from "../connectors/_lib/aws-cli.ts";
import { ErasedDuringRunError } from "../db/erasure-watch.ts";
import { findHoneytokensIn } from "../honeytoken/match.ts";
import { reportHoneytokenHit } from "../honeytoken/report.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { inOrder } from "../util/in-order.ts";
import { AwsReadError, awsCallOf, awsIam, isSubjectArn } from "./aws-iam.ts";
import { readInventory, withoutDecoys } from "./inventory.ts";
import type { AccessStore, ReportSubject } from "./store.ts";
import { ACCESS_SERVICE_ID } from "./types.ts";
import { relevantUse } from "./unused.ts";
import { type ReportDeps, readUseReport } from "./use-report.ts";
import type { AccessWatch } from "./watch.ts";

export const ACCESS_INTERVAL_MS = 6 * 3_600_000;
const REPORTS_PER_RUN = 100;
const REPORTS_FOR_MS = 10 * 60_000;
export const OFF_REASON = "[access_review] does not turn AWS on";
const CONFIG_REFUSED = "[access_review] in nimbus.toml is refused: ";
const ODD_ARN = "AWS's name for it has characters this release does not ask about";

/** Why nothing can run, or null. */
export function accessReviewRefusal(config: StrictConfig<AccessReviewConfig>): string | null {
  if (config.kind === "error") return `${CONFIG_REFUSED}${config.message}`;
  return config.config.aws ? null : OFF_REASON;
}

/** Whether a recorded pause is one of ours, so a restart may lift it. */
export const isAccessReviewRefusal = (reason: string | null | undefined): boolean =>
  reason === OFF_REASON || reason?.startsWith(CONFIG_REFUSED) === true;

export interface AccessSyncDeps {
  /** Read at every run, so an edit takes effect on the next one. */
  readonly config: () => StrictConfig<AccessReviewConfig>;
  readonly openStore: (signal: AbortSignal) => AccessStore;
  /** Called after a whole run. */
  readonly watch?: AccessWatch;
  readonly awsCall?: typeof awsCallOf;
  readonly now?: () => number;
  readonly wait?: (ms: number) => Promise<void>;
}

export type AccessSyncable = Syncable & {
  /** Ends a run in flight. Later runs of this syncable write nothing. */
  readonly stop: () => Promise<void>;
};

interface ReportsRun extends ReportDeps {
  readonly store: AccessStore;
  readonly account: string;
  readonly signal: AbortSignal;
}

/** Why the rest of the reports are not asked for in this run; `undefined` goes on with the next one. */
async function readOne(
  run: ReportsRun,
  { arn, entries }: ReportSubject,
): Promise<AwsReadError | undefined> {
  const { store, account, signal } = run;
  store.attempt(account, arn, run.now());
  try {
    if (!isSubjectArn(arn)) throw new AwsReadError("failed", ODD_ARN);
    const { startedAt, rows } = await readUseReport(run, arn);
    const use = relevantUse(entries, rows);
    const decoys = findHoneytokensIn(use);
    reportHoneytokenHit(decoys, "index", ACCESS_SERVICE_ID);
    if (decoys.length > 0) throw new AwsReadError("failed", "it names a planted decoy");
    store.saveReport(account, arn, use, startedAt);
    return undefined;
  } catch (e) {
    // A stopped run ends its AWS command, which looks like a failure: the stop is the reason.
    signal.throwIfAborted();
    if (!(e instanceof AwsReadError)) throw e;
    store.reportFailed(account, arn, e.gap);
    return e.kind === "failed" ? undefined : e;
  }
}

async function readReports(run: ReportsRun): Promise<void> {
  const { store, account, now } = run;
  const until = now() + REPORTS_FOR_MS;
  let ended: AwsReadError | undefined;
  await inOrder(store.subjects(account, REPORTS_PER_RUN), async (subject) => {
    if (ended === undefined && now() < until) ended = await readOne(run, subject);
  });
  store.reportsEnded(account, ended?.gap ?? null);
  // A limit passes by itself. A missing permission does not, so the sync says it failed.
  if (ended?.kind === "denied") throw ended;
}

export function createAccessSyncable(options: AccessSyncDeps): AccessSyncable {
  let stopping = new AbortController();
  const now = options.now ?? Date.now;
  let running: Promise<unknown> = Promise.resolve();

  const run = async (ctx: SyncContext, signal: AbortSignal): Promise<void> => {
    const wait = options.wait ?? ((ms: number) => delay(ms, undefined, { signal }));
    const refusal = accessReviewRefusal(options.config());
    if (refusal !== null) throw new Error(refusal);
    // Opened before the first wait: rows erased from here on do not come back.
    const store = options.openStore(signal);
    const credentials = await awsCredentialsExtra(ctx);
    if (credentials === null) return;
    const aws = awsIam((options.awsCall ?? awsCallOf)(ctx, signal, credentials));
    const account = await aws.account();
    store.begin(account, now());
    try {
      const at = now();
      const { kept, heldBack } = withoutDecoys(await readInventory(aws));
      store.saveInventory(account, kept, heldBack, at);
    } catch (e) {
      signal.throwIfAborted();
      if (e instanceof AwsReadError) store.inventoryFailed(account, e.gap);
      throw e;
    }
    await readReports({ aws, now, wait, store, account, signal });
    await options.watch?.(store, now());
  };

  const stop = async (): Promise<void> => {
    stopping.abort();
    await running;
  };

  return {
    serviceId: ACCESS_SERVICE_ID,
    defaultIntervalMs: ACCESS_INTERVAL_MS,
    initialSyncDepthDays: 1,
    preflight: () => accessReviewRefusal(options.config()),
    async sync(ctx, cursor): Promise<SyncResult> {
      const t0 = performance.now();
      const { signal } = stopping;
      if (!signal.aborted) {
        const current = run(ctx, signal);
        running = current.catch(() => {});
        await current.catch((e: unknown) => {
          if (!signal.aborted && !(e instanceof ErasedDuringRunError)) throw e;
        });
      }
      return syncNoopResult(cursor, t0);
    },
    abortForRemoval: async () => {
      await stop();
      stopping = new AbortController(); // connected again, it may run
    },
    stop,
  };
}
