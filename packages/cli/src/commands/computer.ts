import { interactiveCommandDeps } from "../lib/approval-broadcast.ts";
import { processTty } from "../lib/owner-terminal.ts";
import { parseComputerBrowserArgs } from "./computer/browser-args.ts";
import { onProcessInterrupt, type RunComputerDeps } from "./computer/deps.ts";
import { CU_EXIT_CODES } from "./computer/exit-codes.ts";
import { runComputerLaneSession } from "./computer/lane-session.ts";
import type { ComputerSessionStatusEntry } from "./computer/session-watch.ts";
import { parseComputerTerminalArgs } from "./computer-terminal-args.ts";

export {
  type ParsedComputerBrowserArgs,
  parseComputerBrowserArgs,
  resolveOrigin,
} from "./computer/browser-args.ts";
export {
  type ActionPromptInput,
  type BrowserEnvelopePromptInput,
  type EnvelopePromptInput,
  formatActionPrompt,
  formatEnvelopePrompt,
  handleActionBroadcast,
  handleEnvelopeBroadcast,
  type TerminalEnvelopePromptInput,
} from "./computer/consent-prompts.ts";
export {
  type ComputerClient,
  type OutcomeSink,
  onProcessInterrupt,
  type RunComputerDeps,
} from "./computer/deps.ts";
export { CU_EXIT_CODES, cuOutcomeExitCode } from "./computer/exit-codes.ts";
export { REFUSAL_MESSAGES } from "./computer/refusal-messages.ts";

const defaultDeps: RunComputerDeps = {
  // The call can block on the owner answering an envelope/action prompt, and this command then
  // watches the session for as long as it stays open — the interactive budget the shared base
  // connects with, not the 30s default.
  ...interactiveCommandDeps(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onSignal: onProcessInterrupt,
  tty: processTty,
};

/** `nimbus computer browser` — opens a confined headless browser session and watches it. */
async function runComputerBrowser(args: string[], deps: RunComputerDeps): Promise<void> {
  await runComputerLaneSession(args, deps, parseComputerBrowserArgs, (parsed) => ({
    lane: "browser",
    navigateOrigins: parsed.navigateOrigins,
    scriptOrigins: parsed.scriptOrigins,
    ...(parsed.maxActions === undefined ? {} : { maxActions: parsed.maxActions }),
    ...(parsed.maxWallClockMs === undefined ? {} : { maxWallClockMs: parsed.maxWallClockMs }),
  }));
}

export {
  type ParsedComputerTerminalArgs,
  parseComputerTerminalArgs,
} from "./computer-terminal-args.ts";

/**
 * `nimbus computer terminal` — opens a sandboxed shell session and watches it.
 *
 * A PASSIVE LISTENER, exactly like `runComputerBrowser`, and for the same recorded reason: letting
 * the local operator type commands here would render `model said (UNTRUSTED — a claim, not a fact):
 * (none)` on every prompt, teaching the owner that the line is routinely empty and skippable —
 * which destroys the vigilance the fact/claim split exists to build, on the one surface this whole
 * design leans on a human reading carefully.
 */
async function runComputerTerminal(args: string[], deps: RunComputerDeps): Promise<void> {
  await runComputerLaneSession(args, deps, parseComputerTerminalArgs, (parsed) => ({
    lane: "terminal",
    cwd: parsed.cwd,
    ...(parsed.shellId === undefined ? {} : { shellId: parsed.shellId }),
    ...(parsed.maxActions === undefined ? {} : { maxActions: parsed.maxActions }),
    ...(parsed.maxWallClockMs === undefined ? {} : { maxWallClockMs: parsed.maxWallClockMs }),
  }));
}

async function runComputerSessions(deps: RunComputerDeps): Promise<void> {
  try {
    const { sessions } = (await deps.runWithClient((c) =>
      c.call("computer.sessionStatus", {}),
    )) as { sessions: ComputerSessionStatusEntry[] };
    const rows = sessions.map((s) => {
      const reason = s.closeReason === null ? "" : `  (${s.closeReason})`;
      return `${s.sessionId}  ${s.lane}  ${s.open ? "open" : "closed"}  actions=${s.actionsUsed}${reason}\n`;
    });
    deps.sink.out(rows.length === 0 ? "No computer-use sessions.\n" : rows.join(""));
  } catch (e) {
    deps.sink.err(`${e instanceof Error ? e.message : String(e)}\n`);
    deps.setExitCode(CU_EXIT_CODES.refused);
  }
}

async function runComputerClose(rest: string[], deps: RunComputerDeps): Promise<void> {
  const sessionId = rest[0];
  if (sessionId === undefined) {
    deps.sink.err("Usage: nimbus computer close <session-id>\n");
    deps.setExitCode(CU_EXIT_CODES.refused);
    return;
  }
  try {
    const out = (await deps.runWithClient((c) =>
      c.call("computer.sessionClose", { sessionId }),
    )) as { status: string };
    deps.sink.out(`${out.status}\n`);
    if (out.status !== "closed") deps.setExitCode(CU_EXIT_CODES.refused);
  } catch (e) {
    deps.sink.err(`${e instanceof Error ? e.message : String(e)}\n`);
    deps.setExitCode(CU_EXIT_CODES.refused);
  }
}

const COMPUTER_USAGE = "Usage: nimbus computer <browser|terminal|sessions|close> ...";

/**
 * `nimbus computer` — the terminal surface through which the LOCAL owner opens a computer-use
 * session and answers its consent prompts (I35). See the doc comments under `computer/` for the
 * per-subcommand behaviour and {@link REFUSAL_MESSAGES} for why `browser` almost always ends in
 * `ERR_CU_NO_BROWSER` today.
 */
export async function runComputer(
  args: string[],
  deps: RunComputerDeps = defaultDeps,
): Promise<void> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "browser":
      await runComputerBrowser(rest, deps);
      return;
    case "terminal":
      await runComputerTerminal(rest, deps);
      return;
    case "sessions":
      await runComputerSessions(deps);
      return;
    case "close":
      await runComputerClose(rest, deps);
      return;
    default:
      deps.sink.err(`${COMPUTER_USAGE}\n`);
      deps.setExitCode(CU_EXIT_CODES.refused);
      return;
  }
}
