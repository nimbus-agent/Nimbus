export function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

export { flagValueAfter as takeFlagValue } from "../../lib/flag-parsing.ts";

export function stripFlags(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (
      a === "--yes" ||
      a === "-y" ||
      a === "--json" ||
      a === "--model" ||
      a === "--remote" ||
      a === "--clean-deps" ||
      a?.startsWith("--network=") === true
    ) {
      continue;
    }
    if (
      a === "--filter" ||
      a === "--publisher-key" ||
      a === "--registry" ||
      a === "--version" ||
      a === "--channel" ||
      a === "--to" ||
      a === "--accept-publisher-key" ||
      a === "--index" ||
      a === "--network" ||
      a === "--into" ||
      a === "--publisher"
    ) {
      i += 1;
      continue;
    }
    out.push(a as string);
  }
  return out;
}
