/** Watches an open computer-use session until it closes, or until an interrupt gives up waiting. */

import type { ComputerClient, RunComputerDeps } from "./deps.ts";
import { CU_EXIT_CODES, exitCodeForCloseReason } from "./exit-codes.ts";

/**
 * The line printed when a watched session closes. Names the gateway's reason when it gave one —
 * `null` is the ordinary owner-initiated close, which needs no parenthetical.
 */
function closedSessionLine(closeReason: string | null): string {
  return closeReason === null ? "Session closed.\n" : `Session closed (${closeReason}).\n`;
}

export interface ComputerSessionStatusEntry {
  readonly sessionId: string;
  readonly lane: string;
  readonly closedAt: number | null;
  readonly closeReason: string | null;
  readonly actionsUsed: number;
  readonly open: boolean;
}

/** How often to re-poll `computer.sessionStatus` while watching an open session. */
const SESSION_POLL_MS = 2000;

/**
 * Sentinel resolved by {@link AbortSignalish.whenAborted}. A unique object rather than a boolean or
 * `undefined`, so `Promise.race` can tell "the abort won" from a legitimate result of the same
 * shape — a status call that resolved to `undefined` must not read as an interrupt.
 */
const ABORTED = Symbol("nimbus.computer.aborted");

/**
 * A minimal cancellation handle. Not `AbortController`: the watch loop races PROMISES (an RPC and a
 * sleep), so what it needs is a promise that settles on abort, and a synchronous predicate for the
 * top-of-loop check. Kept local and tiny so the loop stays readable.
 */
interface AbortSignalish {
  aborted(): boolean;
  whenAborted(): Promise<typeof ABORTED>;
}

const NEVER_ABORTS: AbortSignalish = {
  aborted: () => false,
  whenAborted: () => new Promise<typeof ABORTED>(() => {}),
};

/** An {@link AbortSignalish} plus the `abort()` that trips it. */
export function makeAbort(): AbortSignalish & { abort: () => void } {
  let flag = false;
  let trip: (() => void) | undefined;
  const promise = new Promise<typeof ABORTED>((resolve) => {
    trip = () => resolve(ABORTED);
  });
  return {
    aborted: () => flag,
    whenAborted: () => promise,
    abort: () => {
      flag = true;
      trip?.();
    },
  };
}

/**
 * Watch an already-open session until it closes, printing the action count as it changes and the
 * final close reason — "the action log" the brief asks this command to stream.
 *
 * This is a PASSIVE LISTENER, not a driver, and that is the design rather than a gap.
 * `computer.act` has no production caller from THIS command: what actuates a session is
 * `cu-tools.ts`'s `buildComputerUseTools`, driving `runAction` in-process from inside the gateway
 * and only while a session is live — never over this RPC. This command's only job is to keep both
 * consent-broker handlers registered, close the session cleanly on an interrupt, and show a human
 * what happened, per spec § 9: "opens a session and streams the action log; the owner answers
 * prompts inline" — a listen-and-approve terminal, not a command shell.
 *
 * An earlier version of this command let the LOCAL OPERATOR type actions here directly. That was
 * removed: it never populated `modelDescription`, so every actuating prompt an operator drove
 * themselves rendered `model said (UNTRUSTED — a claim, not a fact): (none)` — every single time —
 * teaching the operator that line is routinely empty and skippable, which destroys exactly the
 * vigilance the fact/claim split exists to build on the one surface this whole design leans on a
 * human reading carefully. It also put "approve a command I just typed" muscle memory directly
 * beside "approve what a model just proposed," in the same terminal — the fatigue failure this
 * design exists to prevent, introduced by the tooling meant to expose it.
 */
export async function watchSessionUntilClosed(
  c: ComputerClient,
  sessionId: string,
  deps: RunComputerDeps,
  abort: AbortSignalish = NEVER_ABORTS,
): Promise<number> {
  let lastActionsUsed = -1;
  for (;;) {
    if (abort.aborted()) return CU_EXIT_CODES.interrupted;
    // RACED against the abort, not merely checked before it. A flag consulted only at the top of
    // the loop leaves the command sitting through whatever is already in flight: a second Ctrl-C
    // arriving while this status request (or the sleep below) is pending printed its recovery
    // guidance and then waited anyway — the exact opposite of what a second interrupt means. The
    // gateway may be wedged, in which case the request never settles at all.
    const status = await Promise.race([
      c.call("computer.sessionStatus", { sessionId }),
      abort.whenAborted(),
    ]);
    if (status === ABORTED) return CU_EXIT_CODES.interrupted;
    const { sessions } = status as { sessions: ComputerSessionStatusEntry[] };
    const entry = sessions[0];
    if (entry === undefined) {
      deps.sink.err(`nimbus: session ${sessionId} is no longer known to the gateway\n`);
      return CU_EXIT_CODES.refused;
    }
    if (entry.actionsUsed !== lastActionsUsed) {
      deps.sink.out(`actions used: ${entry.actionsUsed}\n`);
      lastActionsUsed = entry.actionsUsed;
    }
    if (!entry.open) {
      deps.sink.out(closedSessionLine(entry.closeReason));
      return exitCodeForCloseReason(entry.closeReason);
    }
    // The sleep is raced too: most of this loop's life is spent here, so it is where a second
    // interrupt is most likely to land.
    if ((await Promise.race([deps.sleep(SESSION_POLL_MS), abort.whenAborted()])) === ABORTED) {
      return CU_EXIT_CODES.interrupted;
    }
  }
}
