import { type SecretInputIo, stripOneTrailingNewline } from "./secret-input.ts";

/**
 * Printed when the passphrase of a `nimbus data` archive arrives as an argument. That still works,
 * but a value there is kept in shell history and shown in the process list. Never quotes the value.
 */
export const ARCHIVE_PASSPHRASE_ARGV_WARNING =
  "Warning: a passphrase given on the command line is kept in shell history and shown in the process list. Leave --passphrase out to be asked for it (input is hidden), or pipe it on stdin.";

export interface ArchivePassphraseRequest {
  /** The value after `--passphrase`; `undefined` when the flag was left out. */
  readonly fromArgv: string | undefined;
  /** Ask twice. For a NEW archive: one mistyped passphrase and nothing but the seed opens it. */
  readonly confirm: boolean;
  /** `--yes` or a script consent source answers the approval, so no terminal is needed for it. */
  readonly approvalIsScripted: boolean;
  /** What did not happen, for the refusals: "nothing was written", "nothing was restored". */
  readonly nothing: string;
}

/**
 * The value after `flag`, or `undefined` when the flag is absent. A flag with no value after it
 * (the end of the line, or one of the command's own flags, `commandFlags`) throws `usage`: sending
 * "no passphrase" on to the gateway would report a missing field instead of the mistake.
 *
 * Only the command's own flags count as "the value was left out". A value is not refused for
 * starting with `--`, because a passphrase may: `--passphrase "--archive-secret"` reaches this
 * code without its quotes.
 */
export function flagValue(
  args: readonly string[],
  flag: string,
  usage: string,
  commandFlags: readonly string[],
): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  const value = args[idx + 1];
  if (value === undefined || commandFlags.includes(value)) throw new Error(usage);
  return value;
}

/**
 * With the passphrase piped on stdin there is no terminal left to answer the approval at, so
 * refuse BEFORE reading it (and before reaching the gateway) unless the approval is scripted.
 */
export function assertArchivePassphraseCanBeRead(
  io: SecretInputIo,
  req: ArchivePassphraseRequest,
): void {
  if (req.fromArgv !== undefined || io.stdinIsTty || req.approvalIsScripted) return;
  throw new Error(
    `With the passphrase piped on stdin, the approval cannot be answered at this terminal; add --yes (or --script-consent-source), or run it at a terminal. ${capitalize(req.nothing)}.`,
  );
}

function capitalize(s: string): string {
  return s.length === 0 ? s : `${s.charAt(0).toUpperCase()}${s.slice(1)}`;
}

async function promptOnce(
  io: SecretInputIo,
  message: string,
  req: ArchivePassphraseRequest,
): Promise<string> {
  const typed = await io.readHidden(message);
  if (typed === undefined) throw new Error(`Cancelled; ${req.nothing}.`);
  return typed;
}

/**
 * The passphrase of a `nimbus data` archive: the `--passphrase` value (with a warning), a hidden
 * prompt at a terminal, or stdin when stdin is piped. A blank one, a cancelled prompt and two
 * prompts that differ all throw, and nothing is sent.
 */
export async function readArchivePassphrase(
  io: SecretInputIo,
  req: ArchivePassphraseRequest,
): Promise<string> {
  if (req.fromArgv !== undefined) {
    console.warn(ARCHIVE_PASSPHRASE_ARGV_WARNING);
    return req.fromArgv;
  }
  let value: string;
  if (io.stdinIsTty) {
    value = await promptOnce(io, "Passphrase for the archive (input is hidden)", req);
    if (value.trim() !== "" && req.confirm) {
      const again = await promptOnce(io, "Type the passphrase again", req);
      if (again !== value) throw new Error(`The two passphrases differ; ${req.nothing}.`);
    }
  } else {
    value = stripOneTrailingNewline(await io.readStdin());
  }
  if (value.trim() === "") throw new Error(`The passphrase is blank; ${req.nothing}.`);
  return value;
}
