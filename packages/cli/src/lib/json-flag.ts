/**
 * `args` without `--json`, and whether it was there. For a command whose output is JSON with or
 * without the flag: a script that passes it today keeps working when plain output becomes text.
 */
export function takeJsonFlag(args: readonly string[]): { args: string[]; json: boolean } {
  const rest = args.filter((a) => a !== "--json");
  return { args: rest, json: rest.length !== args.length };
}
