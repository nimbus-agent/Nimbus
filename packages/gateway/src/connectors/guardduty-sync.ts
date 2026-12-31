// The `guardduty` service: every five minutes, the threats GuardDuty found in the Regions of `[aws_security]`, with the
// stored AWS credentials. It only reads. The cursor remembers per Region what was read (`guardduty/region-state.ts`), so
// the reports can say what they could not look at.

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
import { guarddutyClient } from "./guardduty/guardduty-client.ts";
import {
  closedThreat,
  type RegionRun,
  type RegionTurn,
  readRegion,
  writeThreats,
} from "./guardduty/read-region.ts";
import {
  decodeRegions,
  encodeRegions,
  type RegionMemory,
  unreadRegion,
} from "./guardduty/region-state.ts";
import { GUARDDUTY_SERVICE_ID } from "./guardduty/threat-mapping.ts";

const LIMITS: AwsLimits = { timeoutMs: 60_000, maxStdoutBytes: 32 * 1024 * 1024 };
/** After this long a run begins no further Region; the next run goes on there. */
const BEGIN_REGIONS_FOR_MS = 2 * 60_000;
const CLOSE_AT_ONCE = 500;
const OFF = {
  state: "no_detector",
  everywhere: "GuardDuty is not switched on in any of the Regions asked",
};

export type GuarddutySyncDeps = {
  /** Read at every run, so an edit takes effect on the next one. */
  readonly config: () => StrictConfig<AwsSecurityConfig>;
  /** Test seams. */
  readonly awsCall?: typeof awsCallOf;
  readonly now?: () => number;
};

export type GuarddutySyncable = Syncable & {
  /** Ends a run in flight. Later runs of this syncable write nothing. */
  readonly stop: () => Promise<void>;
};

/**
 * Whether nobody watches this detector any more: its Region is not in the settings, or that Region has answered with
 * another detector or with none. A Region that was not reached, failed or refused says nothing.
 */
function isUnwatched(
  memory: readonly RegionMemory[],
  stored: { readonly detectorId: string; readonly region: string },
): boolean {
  const its = memory.find((r) => r.region === null || r.region === stored.region);
  if (its === undefined) return true;
  const answered = its.detectorId !== null || its.state === "no_detector";
  return answered && its.detectorId !== stored.detectorId;
}

type CloseRun = Pick<RegionRun, "nowMs" | "now"> & {
  readonly ctx: Pick<
    SyncContext,
    "openThreatDetectors" | "storedOpenThreats" | "writeBatch" | "upsertItem"
  >;
};

/** How many threats were closed because nobody watches them any more. An empty memory: none is watched. */
export function closeUnwatched(run: CloseRun, memory: readonly RegionMemory[]): number {
  const { ctx, nowMs } = run;
  let closed = 0;
  for (const stored of ctx.openThreatDetectors()) {
    if (!isUnwatched(memory, stored)) continue;
    let afterId: string | null = null;
    do {
      const threats = ctx.storedOpenThreats(stored.detectorId, afterId, CLOSE_AT_ONCE);
      const its = threats.filter((t) => t.region === stored.region);
      writeThreats(
        run,
        its.map((threat) => closedThreat(threat, "not_watched", nowMs)),
      );
      closed += its.length;
      afterId = threats.length < CLOSE_AT_ONCE ? null : (threats.at(-1)?.id ?? null);
    } while (afterId !== null);
  }
  return closed;
}

function sayUnreadable({ ctx }: RegionRun, turns: readonly RegionTurn[]): void {
  const unreadable = turns.reduce((sum, t) => sum + t.unreadable, 0);
  if (unreadable === 0) return;
  ctx.logger.warn(
    { serviceId: GUARDDUTY_SERVICE_ID, unreadable },
    "guardduty sync: findings that could not be read were left out",
  );
}

export function createGuarddutySyncable(deps: GuarddutySyncDeps): GuarddutySyncable {
  const { config, awsCall = awsCallOf, now = Date.now } = deps;

  const sync = async (
    ctx: SyncContext,
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<SyncResult> => {
    const t0 = performance.now();
    const regions = regionsToRead(config(), "guardduty");
    if (typeof regions === "string") throw new Error(regions);
    const credentials = await awsCredentialsExtra(ctx);
    if (credentials === null) return syncNoopResult(cursor, t0);
    const call = awsCall(ctx, signal, credentials);
    const client = guarddutyClient(async (args) => {
      const answer = await call(args, LIMITS);
      signal.throwIfAborted(); // nothing is written after a stop
      return answer;
    });
    const nowMs = now();
    const carried = carryRegions(decodeRegions(cursor, nowMs), regions, unreadRegion);
    const ownRegion = credentials["AWS_DEFAULT_REGION"];
    const named = await withOwnName(carried, ownRegion, client.profileRegion, unreadRegion);
    const timeLeft = (): boolean => now() - nowMs < BEGIN_REGIONS_FOR_MS;
    const run: RegionRun = { ctx, client, nowMs, now };
    const { memory, turns } = await readInTurn(named, timeLeft, (before) =>
      readRegion(run, before),
    );
    sayUnreadable(run, turns);
    const stored = turns.reduce((sum, t) => sum + t.stored, closeUnwatched(run, memory));
    const failure = runFailure(turns, OFF);
    // The cursor goes with the failure: the reports read from it which Regions are missing.
    if (failure !== null) throw roundFailed(failure, encodeRegions(memory));
    return syncPassCursorSuccess(t0, 0, encodeRegions(memory), stored);
  };

  return {
    serviceId: GUARDDUTY_SERVICE_ID,
    defaultIntervalMs: defaultSyncIntervalMsForService(GUARDDUTY_SERVICE_ID),
    initialSyncDepthDays: 0,
    preflight: () => {
      const regions = regionsToRead(config(), "guardduty");
      return typeof regions === "string" ? regions : null;
    },
    ...stoppableSync(sync),
  };
}
