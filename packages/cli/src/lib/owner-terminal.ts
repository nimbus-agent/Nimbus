/**
 * The one rule for an approval only a person can give (OR-P2-NOTTY, 2026-11-29): before anything is
 * sent to the gateway, check that this process has an interactive terminal (stdin AND stdout are
 * TTYs). With none, print "<command> needs an interactive terminal for owner approval", exit 2 and
 * send nothing, so no prompt is raised that nobody can see or answer.
 *
 * It applies to a command whose approval is PERSON-ONLY (`nimbus exec`, `nimbus computer`,
 * `nimbus tool create|save`, `nimbus approvals approve`), and to a command that accepts scripted
 * consent only when none is in effect (`--yes`, `--script-consent-source`,
 * `NIMBUS_SCRIPT_CONSENT_SOURCE`): scripted consent keeps working with no terminal.
 *
 * Exit codes for these commands: 2 for a usage or no-terminal refusal, 1 for a denial or a prompt
 * nobody answered. Never 126/127 (the shell's "not executable" / "not found") or a private code.
 */

/** Exit code for a usage error or a refusal that sent nothing (no interactive terminal). */
export const OWNER_REFUSED_EXIT = 2;

/** Exit code for an owner's "No" and for a prompt that timed out unanswered. */
export const OWNER_NOT_APPROVED_EXIT = 1;

/** What the CLI prints for a prompt that was shown and never answered (never "denied by owner"). */
export const NO_ANSWER_LINE = "no answer (the prompt timed out)";

/** The stderr line for a refused owner approval: `denied` for an owner "No", else {@link NO_ANSWER_LINE}. */
export const ownerNoLine = (status: string, denied: string): string =>
  `nimbus: ${status === "no_answer" ? NO_ANSWER_LINE : denied}
`;

/** Which of stdin and stdout are terminals. */
export interface TtyState {
  readonly stdin: boolean;
  readonly stdout: boolean;
}

/** The terminal state of THIS process, read at each call. */
export function processTty(): TtyState {
  return { stdin: process.stdin.isTTY === true, stdout: process.stdout.isTTY === true };
}

/** True when a person could see and answer a prompt here. */
export function hasOwnerTerminal(tty: TtyState = processTty()): boolean {
  return tty.stdin && tty.stdout;
}

/** The refusal line: `<command> needs an interactive terminal for owner approval`. */
export function ownerTerminalRefusal(command: string): string {
  return `${command} needs an interactive terminal for owner approval`;
}

/** Where a refusal is written and how the exit code is set; injected so a test needs no process. */
export interface OwnerTerminalIo {
  readonly err: (s: string) => void;
  readonly setExitCode: (code: number) => void;
}

/**
 * Check for an interactive terminal; on none, print the refusal (with `hint`, when given), set exit
 * code 2 and return false so the caller returns before it connects or sends anything.
 *
 * `scripted` is true when a scripted consent source is in effect and this action may use one: the
 * check is then skipped (the caller's handler answers, and a script is not a terminal).
 */
export function requireOwnerTerminal(
  command: string,
  io: OwnerTerminalIo,
  opts: { readonly tty?: TtyState; readonly scripted?: boolean; readonly hint?: string } = {},
): boolean {
  if (opts.scripted === true || hasOwnerTerminal(opts.tty)) return true;
  io.err(`${ownerTerminalRefusal(command)}\n`);
  io.err(`${opts.hint ?? "Nothing was sent to the gateway."}\n`);
  io.setExitCode(OWNER_REFUSED_EXIT);
  return false;
}

/**
 * Whether scripted consent is in effect for a command that accepts it: its own `--yes` or
 * `--script-consent-source`, or `NIMBUS_SCRIPT_CONSENT_SOURCE` in the environment.
 */
export function scriptedConsentInEffect(opts: {
  readonly yes?: boolean;
  readonly scriptConsentSource?: string;
}): boolean {
  if (opts.yes === true) return true;
  if (opts.scriptConsentSource !== undefined && opts.scriptConsentSource.length > 0) return true;
  const env = process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
  return env !== undefined && env.length > 0;
}

/**
 * {@link requireOwnerTerminal} bound to this process: stderr for the refusal, `process.exitCode` for
 * the code. For a command that has no injected sink. Returns false when the caller must stop.
 */
export function requireProcessOwnerTerminal(command: string, scripted = false): boolean {
  return requireOwnerTerminal(
    command,
    {
      err: (s) => process.stderr.write(s),
      setExitCode: (c) => {
        process.exitCode = c;
      },
    },
    { scripted },
  );
}

/** `--yes`, `-y` and any spelling of `--script-consent-source`: a person approves, nothing else. */
export function isConsentShortcut(a: string): boolean {
  return a === "--yes" || a === "-y" || a.startsWith("--script-consent-source");
}
