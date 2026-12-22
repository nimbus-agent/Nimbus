/** The flag reading the `nimbus index` subcommands share. */

export function takeFlag(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0 || i + 1 >= args.length) return undefined;
  return args[i + 1];
}

export function takeBool(args: string[], flag: string): boolean {
  return args.includes(flag);
}
