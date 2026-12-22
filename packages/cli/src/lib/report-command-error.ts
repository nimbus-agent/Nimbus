/** Where a command's output goes. */
export interface CommandSink {
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
}

/**
 * A command's failed call, reported the way `--json` asked for: `{"error": …}` on stdout, or one
 * line on stderr with `clean` applied, since a refusal can quote text the owner did not write.
 * Returns the exit code.
 */
export function reportCommandError(
  e: unknown,
  json: boolean,
  sink: CommandSink,
  clean: (s: string) => string,
): 1 {
  const msg = e instanceof Error ? e.message : String(e);
  if (json) sink.out(`${JSON.stringify({ error: msg })}\n`);
  else sink.err(`${clean(msg)}\n`);
  return 1;
}
