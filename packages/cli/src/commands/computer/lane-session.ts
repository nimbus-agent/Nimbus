/** Opens a computer-use session on one lane, answers its prompts and watches it (I35). */

import { NO_ANSWER_LINE, requireOwnerTerminal } from "../../lib/owner-terminal.ts";
import { handleActionBroadcast, handleEnvelopeBroadcast } from "./consent-prompts.ts";
import type { RunComputerDeps } from "./deps.ts";
import { CU_EXIT_CODES } from "./exit-codes.ts";
import { describeRefusal } from "./refusal-messages.ts";
import { makeAbort, watchSessionUntilClosed } from "./session-watch.ts";

interface OpenSessionResultShape {
  readonly status: string;
  readonly sessionId?: string;
  readonly code?: string;
}

/**
 * Open a computer-use session on one lane and watch it — the whole of `nimbus computer browser`
 * and `nimbus computer terminal` except the two things that genuinely differ between them: how the
 * argv parses, and what `computer.sessionOpen` is handed.
 *
 * ONE implementation rather than a copy per lane. Everything here is a property of the SESSION,
 * not of the lane:
 *
 *  - Both prompt handlers are registered BEFORE the open call, matching `exec.ts`: a broadcast can
 *    share a socket chunk with the RPC response. The envelope prompt fires (if at all) during
 *    `sessionOpen`; the action prompt fires for every `actuating` action for the life of the
 *    session, driven by whatever else is acting on it.
 *  - All three non-`open` reply shapes are reported the same way and map to the same exit codes.
 *  - Ctrl-C asks the GATEWAY to close the session rather than merely exiting this process. The
 *    session belongs to the gateway: an abandoned lane sits inside an approved envelope with
 *    nothing watching it until its wall-clock ceiling expires — for the default `[computer_use]`
 *    bounds, five minutes — and the owner gets no signal it is still there beyond `nimbus computer
 *    sessions`. A SECOND interrupt stops waiting: if the first close is not landing, blocking the
 *    user's terminal on it is the wrong trade, and the message names the recovery command rather
 *    than leaving them to find it.
 *
 * A PASSIVE LISTENER on both lanes, and for the same recorded reason: letting the local operator
 * drive actions from here would render `model said (UNTRUSTED — a claim, not a fact): (none)` on
 * every prompt, teaching the owner that the line is routinely empty and skippable — which destroys
 * the vigilance the fact/claim split exists to build, on the one surface this whole design leans
 * on a human reading carefully.
 */
export async function runComputerLaneSession<P>(
  args: string[],
  deps: RunComputerDeps,
  parse: (args: string[]) => P,
  openParams: (parsed: P) => Record<string, unknown>,
): Promise<void> {
  let parsed: P;
  try {
    parsed = parse(args);
  } catch (e) {
    deps.sink.err(`${e instanceof Error ? e.message : String(e)}\n`);
    deps.setExitCode(CU_EXIT_CODES.refused);
    return;
  }

  // OR-P2-NOTTY: a computer-use session is approved by a person only, so with no interactive
  // terminal nothing is sent and no prompt is raised.
  if (
    !requireOwnerTerminal(
      "nimbus computer",
      { err: deps.sink.err, setExitCode: deps.setExitCode },
      { tty: deps.tty() },
    )
  ) {
    return;
  }

  try {
    let exitCode = 0;
    await deps.runWithClient(async (c) => {
      c.onNotification("computer.envelopeRequest", (params: unknown) =>
        handleEnvelopeBroadcast(params, deps.ask, (requestId, approved) =>
          // The prompt is the interactive confirm at this terminal: a person answered (I35, OR-MCU-2).
          c.call("computer.approvalRespond", { requestId, approved, answerSource: "human" }),
        ),
      );
      c.onNotification("computer.actionRequest", (params: unknown) =>
        handleActionBroadcast(params, deps.ask, (requestId, approved) =>
          // The prompt is the interactive confirm at this terminal: a person answered (I35, OR-MCU-2).
          c.call("computer.approvalRespond", { requestId, approved, answerSource: "human" }),
        ),
      );

      const openResult = (await c.call(
        "computer.sessionOpen",
        openParams(parsed),
      )) as OpenSessionResultShape;

      if (openResult.status === "denied") {
        deps.sink.err("nimbus: session denied by owner\n");
        exitCode = CU_EXIT_CODES.deniedByOwner;
        return;
      }
      if (openResult.status === "no_answer") {
        deps.sink.err(`nimbus: ${NO_ANSWER_LINE}\n`);
        exitCode = CU_EXIT_CODES.noAnswer;
        return;
      }
      if (openResult.status === "refused") {
        deps.sink.err(`${describeRefusal(openResult.code ?? "unknown")}\n`);
        exitCode = CU_EXIT_CODES.refused;
        return;
      }
      if (openResult.status !== "open" || openResult.sessionId === undefined) {
        deps.sink.err(`nimbus: unrecognised computer.sessionOpen reply: ${openResult.status}\n`);
        exitCode = CU_EXIT_CODES.refused;
        return;
      }

      const sessionId = openResult.sessionId;
      deps.sink.out(`Session opened: ${sessionId}\n`);

      let interrupted = false;
      const forced = makeAbort();
      const unregisterSignals = deps.onSignal(() => {
        if (interrupted) {
          forced.abort();
          deps.sink.err(
            `nimbus: giving up on a clean close — the session may still be open. Run: nimbus computer close ${sessionId}\n`,
          );
          return;
        }
        interrupted = true;
        deps.sink.err("\nnimbus: interrupted — closing the computer-use session...\n");
        void Promise.resolve(c.call("computer.sessionClose", { sessionId })).catch(() => {
          // The watch loop reports what actually happened to the session; a failed close attempt
          // must not raise here, where nothing can await it.
        });
      });

      try {
        exitCode = await watchSessionUntilClosed(c, sessionId, deps, forced);
      } finally {
        unregisterSignals();
      }
      // A clean close driven by our own interrupt still exits 130: the session ended tidily, but
      // the COMMAND was interrupted, and that is what a caller is asking about.
      if (interrupted) exitCode = CU_EXIT_CODES.interrupted;
    });
    deps.setExitCode(exitCode);
  } catch (e) {
    deps.sink.err(`${e instanceof Error ? e.message : String(e)}\n`);
    deps.setExitCode(CU_EXIT_CODES.refused);
  }
}
