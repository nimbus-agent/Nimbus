/**
 * The `bun build` arguments `scripts/compile-cli.ts` forwards, with the output path resolved ONCE,
 * so the macOS re-sign signs the file the compile actually wrote. A forwarded `--outfile <path>`
 * or `--outfile=<path>` replaces the default `dist/nimbus` (the last one wins, as in `bun build`);
 * every other forwarded flag (`--minify`, …) passes through unchanged.
 */
export function resolveCliBuildArgs(
  forwarded: readonly string[],
  defaultOutfile: string,
): { outfile: string; rest: string[] } {
  let outfile = defaultOutfile;
  const rest: string[] = [];
  for (let i = 0; i < forwarded.length; i++) {
    const arg = forwarded[i] ?? "";
    if (arg === "--outfile" && i + 1 < forwarded.length) {
      outfile = forwarded[i + 1] ?? outfile;
      i++;
    } else if (arg.startsWith("--outfile=")) {
      outfile = arg.slice("--outfile=".length);
    } else {
      rest.push(arg);
    }
  }
  return { outfile, rest };
}
