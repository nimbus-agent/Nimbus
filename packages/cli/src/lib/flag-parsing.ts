/**
 * Returns true and splices the flag out of `args` if it is present.
 * Mutates `args` in-place.
 */
export function hasFlag(args: string[], flag: string): boolean {
  const i = args.indexOf(flag);
  if (i < 0) {
    return false;
  }
  args.splice(i, 1);
  return true;
}

/**
 * Returns the value immediately following `flag` in `args`, or undefined
 * if the flag is absent or has no subsequent value. Splices both the flag
 * and its value out of `args` (mutates in-place).
 */
export function shiftFlag(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0 || args[i + 1] === undefined) {
    return undefined;
  }
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

/** The value following `flag`, without removing either from `args`. */
export function flagValueAfter(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0 || i + 1 >= args.length) {
    return undefined;
  }
  return args[i + 1];
}

/** The value after the flag at `i`; undefined when there is none or another flag follows. */
export function flagValueAt(args: readonly string[], i: number): string | undefined {
  const v = args[i + 1];
  return v === undefined || v.startsWith("--") ? undefined : v;
}
