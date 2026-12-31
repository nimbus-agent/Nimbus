// The `securityhub` service: every hour, the open findings of AWS Security Hub in the Regions of `[aws_security]`, with
// the stored AWS credentials. It only reads. What Security Hub no longer lists is deleted, and only in a Region that was
// really read. The cursor remembers how each Region stands (`securityhub/hub-region-state.ts`) for the reports.

import type { AwsSecurityConfig } from "../config/aws-security-toml.ts";
import type { StrictConfig } from "../config/strict-section.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { roundFailed } from "../sync/request-failed.ts";
import { stoppableSync } from "../sync/stoppable-run.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { type AwsLimits, awsCallOf, awsCredentialsExtra } from "./_lib/aws-cli.ts";
import {
  carryRegions,
  readInTurn,
  regionsToRead,
  runFailure,
  withOwnName,
} from "./_lib/aws-security-run.ts";
import { defaultSyncIntervalMsForService } from "./connector-catalog.ts";
import { hubClient } from "./securityhub/hub-client.ts";
import { HUB_FINDING_TYPE, SECURITY_HUB_SERVICE_ID } from "./securityhub/hub-mapping.ts";
import {
  decodeHubRegions,
  encodeHubRegions,
  type HubRegionMemory,
  unreadHubRegion,
} from "./securityhub/hub-region-state.ts";
import {
  type HubRun,
  type HubTurn,
  readHubRegion,
  regionKey,
} from "./securityhub/read-hub-region.ts";

const LIMITS: AwsLimits = { timeoutMs: 60_000, maxStdoutBytes: 32 * 1024 * 1024 };
/** After this long a run begins no further Region; the next run goes on there. */
const BEGIN_REGIONS_FOR_MS = 10 * 60_000;
const OFF = {
  state: "not_enabled",
  everywhere: "Security Hub is not switched on in any of the Regions asked",
};

export type SecurityHubSyncDeps = {
  /** Read at every run, so an edit takes effect on the next one. */
  readonly config: () => StrictConfig<AwsSecurityConfig>;
  /** Test seams. */
  readonly awsCall?: typeof awsCallOf;
  readonly now?: () => number;
};

export type SecurityHubSyncable = Syncable & {
  /** Ends a run in flight. Later runs of this syncable write nothing. */
  readonly stop: () => Promise<void>;
};

/**
 * Deletes what is no longer open. A Region that failed, refused or had no turn says nothing about its findings, so they
 * stay; those of a Region that is not in the settings any more go.
 */
function sweep(
  ctx: SyncContext,
  configured: ReadonlySet<string>,
  turns: readonly HubTurn[],
): number {
  const keep = [...new Set(turns.flatMap((t) => [...t.ids]))];
  const answered = turns.filter((t) => t.error === null).map((t) => regionKey(t.after.region));
  const key = "read_region";
  return (
    ctx.replaceItemSet(HUB_FINDING_TYPE, keep, { metadataIn: { key, values: answered } }) +
    ctx.replaceItemSet(HUB_FINDING_TYPE, keep, { metadataNotIn: { key, values: [...configured] } })
  );
}

function sayUnreadable(ctx: SyncContext, memory: readonly HubRegionMemory[]): void {
  const unreadable = memory.reduce((sum, r) => sum + r.unreadable, 0);
  if (unreadable === 0) return;
  ctx.logger.warn(
    { serviceId: SECURITY_HUB_SERVICE_ID, unreadable },
    "securityhub sync: findings that could not be read were left out",
  );
}

export function createSecurityHubSyncable(deps: SecurityHubSyncDeps): SecurityHubSyncable {
  const { config, awsCall = awsCallOf, now = Date.now } = deps;

  const sync = async (
    ctx: SyncContext,
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<SyncResult> => {
    const t0 = performance.now();
    const regions = regionsToRead(config(), "security_hub");
    if (typeof regions === "string") throw new Error(regions);
    const credentials = await awsCredentialsExtra(ctx);
    if (credentials === null) return syncNoopResult(cursor, t0);
    const call = awsCall(ctx, signal, credentials);
    const client = hubClient(async (args) => {
      const answer = await call(args, LIMITS);
      signal.throwIfAborted(); // nothing is written after a stop
      return answer;
    });
    const nowMs = now();
    const carried = carryRegions(decodeHubRegions(cursor, nowMs), regions, unreadHubRegion);
    const ownRegion = credentials["AWS_DEFAULT_REGION"];
    const named = await withOwnName(carried, ownRegion, client.profileRegion, unreadHubRegion);
    const configured = new Set(named.map((r) => regionKey(r.region)));
    const run: HubRun = { ctx, client, nowMs, configured };
    const timeLeft = (): boolean => now() - nowMs < BEGIN_REGIONS_FOR_MS;
    const { memory, turns } = await readInTurn(named, timeLeft, (r) => readHubRegion(run, r));
    const deleted = sweep(ctx, configured, turns);
    sayUnreadable(ctx, memory);
    const failure = runFailure(turns, OFF);
    // The cursor goes with the failure: the reports read from it which Regions are missing.
    if (failure !== null) throw roundFailed(failure, encodeHubRegions(memory));
    const stored = turns.reduce((sum, t) => sum + t.stored, 0);
    return syncPassCursorSuccess(t0, 0, encodeHubRegions(memory), stored, deleted);
  };

  return {
    serviceId: SECURITY_HUB_SERVICE_ID,
    defaultIntervalMs: defaultSyncIntervalMsForService(SECURITY_HUB_SERVICE_ID),
    initialSyncDepthDays: 0,
    preflight: () => {
      const regions = regionsToRead(config(), "security_hub");
      return typeof regions === "string" ? regions : null;
    },
    ...stoppableSync(sync),
  };
}
