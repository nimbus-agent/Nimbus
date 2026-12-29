/** The flag reading the `nimbus index` subcommands share. */

export function takeBool(args: string[], flag: string): boolean {
  return args.includes(flag);
}
