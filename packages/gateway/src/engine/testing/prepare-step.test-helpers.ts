import {
  SYNTH_REPLY,
  synthBound,
  synthBoundRow,
} from "../../connectors/connector-writes/bound-fixtures.test-helpers.ts";
import { type PrepareOps, PrepareRefusedError } from "../prepare-step.ts";
import type { PlannedAction } from "../types.ts";

export const ROW = synthBoundRow();
export const BOUND = synthBound();
export const ACTION: PlannedAction = {
  type: "iac.terraform.apply",
  payload: { mcpToolId: "iac_synth_apply", input: { dir: "prod" } },
};

interface FakeTimers {
  readonly timers: { set(fn: () => void, ms: number): unknown; clear(h: unknown): void };
  fire(): void;
  readonly cleared: unknown[];
  readonly delays: number[];
}

export function fakeTimers(): FakeTimers {
  let pending: (() => void) | undefined;
  const cleared: unknown[] = [];
  const delays: number[] = [];
  return {
    timers: {
      set: (fn, ms) => {
        pending = fn;
        delays.push(ms);
        return "h1";
      },
      clear: (h) => cleared.push(h),
    },
    fire: () => pending?.(),
    cleared,
    delays,
  };
}

interface Calls {
  readonly log: string[];
  readonly gated: PlannedAction[];
  readonly dispatched: PlannedAction[];
}

export function opsOf(
  over: Partial<PrepareOps> = {},
  reply: unknown = SYNTH_REPLY,
): { ops: PrepareOps; calls: Calls } {
  const calls: Calls = { log: [], gated: [], dispatched: [] };
  const ops: PrepareOps = {
    gate: async (a) => {
      calls.log.push("gate");
      calls.gated.push(a);
      return "proceed";
    },
    dispatch: async (a) => {
      calls.log.push("dispatch");
      calls.dispatched.push(a);
      return reply;
    },
    ...over,
  };
  return { ops, calls };
}

export async function refusalOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof PrepareRefusedError) return e.reason;
    throw e;
  }
  throw new Error("expected a PrepareRefusedError");
}
