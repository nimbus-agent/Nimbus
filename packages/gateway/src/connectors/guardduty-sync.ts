// The `guardduty` service: every five minutes, the threats GuardDuty found in the Regions of `[aws_security]`, with the
// stored AWS credentials. It only reads. The cursor remembers per Region what was read (`guardduty/region-state.ts`), so
// the reports can say what they could not look at.

import { type AwsSecurityConfig, isAwsRegion } from "../config/aws-security-toml.ts";
import type { StrictConfig } from "../config/strict-section.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { roundFailed } from "../sync/request-failed.ts";
import { stoppableSync } from "../sync/stoppable-run.ts";
import {
  type Syncable,
  type SyncContext,
  type SyncRequestFailedError,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import { type AwsLimits, awsCallOf, awsCredentialsExtra } from "./_lib/aws-cli.ts";
import { defaultSyncIntervalMsForService } from "./connector-catalog.ts";
import { type GuarddutyClient, guarddutyClient } from "./guardduty/guardduty-client.ts";
import { closedThreat, type RegionRun, readRegion, writeThreats } from "./guardduty/read-region.ts";
import {
  carryRegions,
  decodeRegions,
  encodeRegions,
  type RegionMemory,
  turnOrder,
  unreadRegion,
} from "./guardduty/region-state.ts";
import { GUARDDUTY_SERVICE_ID } from "./guardduty/threat-mapping.ts";

const LIMITS: AwsLimits = { timeoutMs: 60_000, maxStdoutBytes: 32 * 1024 * 1024 };
/** After this long a run begins no further Region; the next run goes on there. */
const BEGIN_REGIONS_FOR_MS = 2 * 60_000;
const CLOSE_AT_ONCE = 500;
const OFF_REASON = "[aws_security] does not turn GuardDuty on";
const CONFIG_REFUSED = "[aws_security] in nimbus.toml is refused: ";
const ON_NOWHERE = "GuardDuty is not switched on in any of the Regions asked";

/** Whether a recorded pause is one of ours, so a restart may lift it. */
export const isAwsSecurityRefusal = (reason: string | null | undefined): boolean =>
  reason === OFF_REASON || reason?.startsWith(CONFIG_REFUSED) === true;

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

/** The Regions to read, or why nothing can run. */
function regionsOf(config: StrictConfig<AwsSecurityConfig>): readonly string[] | string {
  if (config.kind === "error") return `${CONFIG_REFUSED}${config.message}`;
  return config.config.guardduty ? config.config.regions : OFF_REASON;
}

/** The profile's own Region gets its name. When that is another one than before, it is read afresh. */
async function withOwnName(
  memory: readonly RegionMemory[],
  storedRegion: string | undefined,
  client: GuarddutyClient,
): Promise<readonly RegionMemory[]> {
  const [own] = memory;
  if (own?.region !== null) return memory;
  const named = storedRegion ?? (await client.profileRegion());
  const name = named !== null && isAwsRegion(named) ? named : null;
  const moved = own.name !== null && name !== null && own.name !== name;
  return [{ ...(moved ? unreadRegion(null) : own), name }];
}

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

type Failure = { readonly refused: boolean; readonly error: SyncRequestFailedError };

type Round = {
  readonly memory: readonly RegionMemory[];
  /** How many Regions could be read. */
  readonly read: number;
  readonly failures: readonly Failure[];
  readonly stored: number;
};

async function readRegions(
  run: RegionRun,
  start: readonly RegionMemory[],
  timeLeft: () => boolean,
): Promise<Round> {
  let memory = start;
  const failures: Failure[] = [];
  let read = 0;
  let stored = 0;
  let unreadable = 0;
  for (const before of turnOrder(start)) {
    if (!timeLeft()) break;
    const turn = await readRegion(run, before);
    const { state } = turn.after;
    memory = memory.map((r) => (r === before ? turn.after : r));
    stored += turn.stored;
    unreadable += turn.unreadable;
    if (turn.error !== null) failures.push({ refused: state === "not_allowed", error: turn.error });
    else if (state !== "no_detector") read += 1;
  }
  if (unreadable > 0) {
    run.ctx.logger.warn(
      { serviceId: GUARDDUTY_SERVICE_ID, unreadable },
      "guardduty sync: findings that could not be read were left out",
    );
  }
  return { memory, read, failures, stored };
}

/** Why the whole run counts as failed, or null. One refused Region is enough: that does not pass by itself. */
function failureOf(read: number, failures: readonly Failure[]): string | null {
  const refused = failures.find((f) => f.refused);
  if (refused !== undefined) return refused.error.message;
  return read > 0 ? null : (failures[0]?.error.message ?? ON_NOWHERE);
}

export function createGuarddutySyncable(deps: GuarddutySyncDeps): GuarddutySyncable {
  const { config, awsCall = awsCallOf, now = Date.now } = deps;

  const sync = async (
    ctx: SyncContext,
    cursor: string | null,
    signal: AbortSignal,
  ): Promise<SyncResult> => {
    const t0 = performance.now();
    const regions = regionsOf(config());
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
    const carried = carryRegions(decodeRegions(cursor, nowMs), regions);
    const named = await withOwnName(carried, credentials["AWS_DEFAULT_REGION"], client);
    const timeLeft = (): boolean => now() - nowMs < BEGIN_REGIONS_FOR_MS;
    const run: RegionRun = { ctx, client, nowMs, now };
    const { memory, read, failures, ...round } = await readRegions(run, named, timeLeft);
    const stored = round.stored + closeUnwatched(run, memory);
    const failure = failureOf(read, failures);
    // The cursor goes with the failure: the reports read from it which Regions are missing.
    if (failure !== null) throw roundFailed(failure, encodeRegions(memory));
    return syncPassCursorSuccess(t0, 0, encodeRegions(memory), stored);
  };

  return {
    serviceId: GUARDDUTY_SERVICE_ID,
    defaultIntervalMs: defaultSyncIntervalMsForService(GUARDDUTY_SERVICE_ID),
    initialSyncDepthDays: 0,
    preflight: () => {
      const regions = regionsOf(config());
      return typeof regions === "string" ? regions : null;
    },
    ...stoppableSync(sync),
  };
}
