/** The restart `nimbus init` offers when the running gateway has not loaded this folder. */

import type { InitDeps, InitOutcome, RestartBlock, RestartCheck } from "./types.ts";

function blocked(because: RestartBlock): InitOutcome {
  return { kind: "restart-required", because };
}

/** What a restart would interrupt, one line each; empty when nothing would be. */
function interruptions(check: RestartCheck | null): string[] {
  if (check === null) return ["This gateway could not check whether something is in progress."];
  const { pendingApprovals: approvals, runningTasks: tasks } = check;
  const lines: string[] = [];
  if (approvals > 0) {
    lines.push(
      approvals === 1
        ? "1 approval is waiting for an answer; a restart drops it."
        : `${String(approvals)} approvals are waiting for an answer; a restart drops them.`,
    );
  }
  if (tasks > 0) {
    lines.push(
      tasks === 1
        ? "1 task is running; a restart cuts it off."
        : `${String(tasks)} tasks are running; a restart cuts them off.`,
    );
  }
  return lines;
}

/**
 * Asks, and stops the gateway on a yes. `"restarting"` means it is gone and the caller starts the new
 * one; anything else is the outcome of a run that left the gateway as it was.
 */
export async function offerRestart(
  deps: InitDeps,
  check: RestartCheck | null,
): Promise<InitOutcome | "restarting"> {
  // Before the terminal check: "nimbus stop" is the wrong advice for the app's gateway either way.
  if (check?.desktopApp === true) return blocked({ kind: "desktop-app" });
  const refusal = deps.restartRefusal();
  if (refusal !== null) return blocked({ kind: "cannot-start", reason: refusal });
  if (!deps.interactive || process.env["CI"] === "true") return { kind: "restart-required" };

  deps.log("");
  deps.log(
    "A gateway is already running and loads folders when it starts, so it cannot see this one.",
  );
  const waiting = interruptions(check);
  for (const line of waiting) deps.log(line);
  if (deps.restartNeedsPassphrase()) {
    deps.log("The new gateway asks for the vault passphrase; without it, Nimbus stays stopped.");
  }
  if (!(await deps.confirmRestart(waiting.length === 0))) return { kind: "restart-required" };
  return (await deps.stopGateway()) ? "restarting" : blocked({ kind: "stop-failed" });
}
