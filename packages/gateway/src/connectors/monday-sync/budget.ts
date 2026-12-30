/**
 * monday.com's daily call limit is one number for the whole account, shared by everyone in the
 * company. This is how much of it Nimbus may use, and when the next run is due. Pure.
 */

import type { CallBudgetState } from "../../sync/call-budget-capabilities.ts";
import { nextUtcMidnight } from "./api.ts";

/** The smallest paid plan's limit, taken when monday does not say. */
export const ASSUMED_TOTAL = 1000;
/** The free plan's limit, taken once the account ran out while its size was unknown. */
export const ASSUMED_SMALL_TOTAL = 200;

const SHARE = 5;
const ACCOUNT_FULL = 0.9;
const MIN_WAIT_MS = 10 * 60 * 1000;
const MAX_WAIT_MS = 6 * 60 * 60 * 1000;
/** monday keeps a page position for 60 minutes; a pass holding one goes on before that. */
const PAGE_POSITION_WAIT_MS = 50 * 60 * 1000;

export type DayPlan = {
  /** The account's daily limit, as told or as assumed. */
  readonly total: number;
  readonly totalKnown: boolean;
  /** What Nimbus may use today. */
  readonly allowance: number;
  readonly used: number;
  /** The account as a whole is nearly out, whoever made the calls. */
  readonly accountFull: boolean;
  /** What is left of the allowance; 0 also when the account as a whole is nearly out. */
  readonly remaining: number;
};

export function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * How many calls the account can still make before it is 90 percent used, counting Nimbus's own
 * since the limit was read. Without a limit from monday there is nothing to measure against.
 */
function accountHeadroom(state: CallBudgetState): number {
  if (state.total === null || state.consumption === null) return Number.POSITIVE_INFINITY;
  const since = state.calls - (state.callsAtRead ?? state.calls);
  return Math.ceil(state.total * ACCOUNT_FULL) - state.consumption - since;
}

export function dayPlan(state: CallBudgetState, dailyCalls: number | undefined): DayPlan {
  const total = state.total ?? (state.smallAccount ? ASSUMED_SMALL_TOTAL : ASSUMED_TOTAL);
  const allowance = dailyCalls ?? Math.floor(total / SHARE);
  const left = accountHeadroom(state);
  return {
    total,
    totalKnown: state.total !== null,
    allowance,
    used: state.calls,
    accountFull: left <= 0,
    remaining: Math.max(0, Math.min(allowance - state.calls, left)),
  };
}

/**
 * Spreads what is left of the allowance over what is left of the day, between 10 minutes and 6
 * hours apart; midnight UTC when nothing is left.
 */
export function nextSyncTime(input: {
  readonly now: number;
  readonly plan: DayPlan;
  readonly callsPerRun: number;
  readonly holdsPagePosition: boolean;
}): number {
  const midnight = nextUtcMidnight(input.now);
  if (input.plan.remaining <= 0) return midnight;
  const spread = ((midnight - input.now) * Math.max(1, input.callsPerRun)) / input.plan.remaining;
  const wait = Math.min(
    Math.max(spread, MIN_WAIT_MS),
    input.holdsPagePosition ? PAGE_POSITION_WAIT_MS : MAX_WAIT_MS,
  );
  return Math.min(midnight, input.now + Math.ceil(wait));
}
