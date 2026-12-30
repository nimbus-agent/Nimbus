// What the services of `[aws_security]` have in common: which Regions a run reads, in which order, and when the run as a
// whole has failed. Each service keeps its own memory per Region; only the fields named here are looked at.

import { type AwsSecurityConfig, isAwsRegion } from "../../config/aws-security-toml.ts";
import type { StrictConfig } from "../../config/strict-section.ts";
import type { SyncRequestFailedError } from "../../sync/types.ts";

const NAMES = { guardduty: "GuardDuty", security_hub: "Security Hub" } as const;
export type AwsSecuritySource = keyof typeof NAMES;

const CONFIG_REFUSED = "[aws_security] in nimbus.toml is refused: ";
const offReason = (name: string): string => `[aws_security] does not turn ${name} on`;

/** Whether a recorded pause is one of ours, so a restart may lift it. */
export function isAwsSecurityRefusal(reason: string | null | undefined): boolean {
  if (reason === null || reason === undefined) return false;
  return reason.startsWith(CONFIG_REFUSED) || Object.values(NAMES).map(offReason).includes(reason);
}

/** The Regions to read, or why nothing can run. */
export function regionsToRead(
  config: StrictConfig<AwsSecurityConfig>,
  source: AwsSecuritySource,
): readonly string[] | string {
  if (config.kind === "error") return `${CONFIG_REFUSED}${config.message}`;
  return config.config[source] ? config.config.regions : offReason(NAMES[source]);
}

/** After this long an answer no longer says how a Region stands. */
export const OLD_AFTER_MS = 48 * 60 * 60_000;

/** `value` when it is null or passes `ok`; undefined when it is damaged. */
export function nullOr<T>(value: unknown, ok: (v: unknown) => v is T): T | null | undefined {
  return value === null || ok(value) ? value : undefined;
}

export const isRegionName = (v: unknown): v is string => typeof v === "string" && isAwsRegion(v);

type AnyRegion = {
  /** Null: the Region of the stored credentials. */
  readonly region: string | null;
  readonly state: string;
  readonly attemptMs: number | null;
  /** What the Region is called, also when it is the profile's own. */
  readonly name: string | null;
};

type Unread<M> = (region: string | null) => M;

/** The memory for the Regions in the settings, none of them meaning the profile's own. */
export function carryRegions<M extends AnyRegion>(
  before: readonly M[] | null,
  regions: readonly string[],
  unread: Unread<M>,
): readonly M[] {
  const wanted: readonly (string | null)[] = regions.length === 0 ? [null] : regions;
  return wanted.map((region) => before?.find((r) => r.region === region) ?? unread(region));
}

/** Those never tried, then the one tried longest ago. */
export function turnOrder<M extends AnyRegion>(memory: readonly M[]): readonly M[] {
  return memory.toSorted((a, b) => (a.attemptMs ?? -1) - (b.attemptMs ?? -1));
}

/** The profile's own Region gets its name. When that is another one than before, it is read afresh. */
export async function withOwnName<M extends AnyRegion>(
  memory: readonly M[],
  storedRegion: string | undefined,
  profileRegion: () => Promise<string | null>,
  unread: Unread<M>,
): Promise<readonly M[]> {
  const [own] = memory;
  if (own?.region !== null) return memory;
  const named = storedRegion === undefined ? await profileRegion() : storedRegion;
  const name = named !== null && isAwsRegion(named) ? named : null;
  const moved = own.name !== null && name !== null && own.name !== name;
  return [{ ...(moved ? unread(null) : own), name }];
}

export type AnyTurn<M> = {
  readonly after: M;
  readonly error: SyncRequestFailedError | null;
};

/** One Region after the other, as long as there is time to begin one. */
export async function readInTurn<M extends AnyRegion, T extends AnyTurn<M>>(
  start: readonly M[],
  timeLeft: () => boolean,
  readOne: (before: M) => Promise<T>,
): Promise<{ readonly memory: readonly M[]; readonly turns: readonly T[] }> {
  let memory = start;
  const turns: T[] = [];
  for (const before of turnOrder(start)) {
    if (!timeLeft()) break;
    const turn = await readOne(before);
    memory = memory.map((r) => (r === before ? turn.after : r));
    turns.push(turn);
  }
  return { memory, turns };
}

/** Why the whole run counts as failed, or null. One refused Region is enough: that does not pass by itself. */
export function runFailure(
  turns: readonly AnyTurn<AnyRegion>[],
  /** The state of a Region where the service is not switched on, and what to say when that is all there is. */
  off: { readonly state: string; readonly everywhere: string },
): string | null {
  const refused = turns.find((t) => t.error !== null && t.after.state === "not_allowed");
  if (refused?.error) return refused.error.message;
  if (turns.some((t) => t.error === null && t.after.state !== off.state)) return null;
  return turns.find((t) => t.error !== null)?.error?.message ?? off.everywhere;
}
