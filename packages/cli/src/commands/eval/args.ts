/** `nimbus eval`'s argv parsing and the usage refusals between its flags. */

export const USAGE =
  "usage: nimbus eval --package <dir> [--suite <file>] [--json]\n       nimbus eval --package <dir> --record <inputs.json> [--out <file>] [--force] [--json]\n       nimbus eval --extension <id> [--json]\n       nimbus eval --installed [--threshold <n>] [--json]";

export interface ParsedArgs {
  pkg?: string;
  suite?: string;
  extension?: string;
  /** `--threshold`, as given; parsed once into `threshold` (or `bad`) by `parseArgs`. */
  thresholdArg?: string;
  threshold?: number;
  /** `--record`: the inputs file; the role runs each case twice and the CLI writes the suite. */
  record?: string;
  /** `--out`: where `--record` writes, package-relative. */
  out?: string;
  force: boolean;
  installed: boolean;
  yes: boolean;
  json: boolean;
  bad?: string;
}

/**
 * The flags that take a value: where the value goes, and the prefix that marks the next argument
 * as another flag instead (`--extension` refuses `-y` as its value; a package path may start `-`).
 */
const VALUE_FLAGS: ReadonlyMap<
  string,
  {
    key: "pkg" | "suite" | "extension" | "thresholdArg" | "record" | "out";
    flagPrefix: string;
  }
> = new Map([
  ["--package", { key: "pkg", flagPrefix: "--" }],
  ["--suite", { key: "suite", flagPrefix: "--" }],
  ["--extension", { key: "extension", flagPrefix: "-" }],
  ["--threshold", { key: "thresholdArg", flagPrefix: "--" }],
  ["--record", { key: "record", flagPrefix: "--" }],
  ["--out", { key: "out", flagPrefix: "--" }],
]);

function applySwitch(out: ParsedArgs, a: string): void {
  if (a === "--json") out.json = true;
  else if (a === "--yes" || a === "-y") out.yes = true;
  else if (a === "--installed") out.installed = true;
  else if (a === "--force") out.force = true;
  else out.bad = `unknown argument: ${a}`;
}

export function parseArgs(args: readonly string[]): ParsedArgs {
  const out: ParsedArgs = { json: false, yes: false, installed: false, force: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    const flag = VALUE_FLAGS.get(a);
    if (flag === undefined) {
      applySwitch(out, a);
      continue;
    }
    const v = args[i + 1];
    if (v === undefined || v.startsWith(flag.flagPrefix)) out.bad = `${a} needs a value`;
    else out[flag.key] = v;
    i++;
  }
  applyThreshold(out);
  return out;
}

/** Parse `--threshold` once: a number, or a usage error (`bad`). A bad value never becomes a number. */
function applyThreshold(out: ParsedArgs): void {
  if (out.thresholdArg === undefined) return;
  const n = parseThreshold(out.thresholdArg);
  if (n !== null) out.threshold = n;
  else out.bad ??= "--threshold must be a whole number from 0 to 100";
}

/** `--threshold <n>`: decimal digits only, 0 to 100; null when it is not that. */
function parseThreshold(v: string): number | null {
  if (!/^\d+$/.test(v)) return null;
  const n = Number(v);
  return n <= 100 ? n : null;
}

function installedUsageProblem(p: ParsedArgs): string | null {
  if (p.pkg !== undefined || p.suite !== undefined || p.extension !== undefined) {
    return `--installed cannot be combined with --package, --suite or --extension\n${USAGE}`;
  }
  return null;
}

function recordUsageProblem(p: ParsedArgs): string | null {
  if (p.record === undefined) {
    return p.out !== undefined || p.force ? `--out and --force need --record\n${USAGE}` : null;
  }
  if (p.pkg === undefined) return `--record needs --package\n${USAGE}`;
  if (p.suite !== undefined || p.extension !== undefined || p.installed) {
    return `--record cannot be combined with --suite, --extension or --installed\n${USAGE}`;
  }
  if (p.thresholdArg !== undefined || p.yes) {
    return `--record cannot be combined with --threshold or --yes\n${USAGE}`;
  }
  return null;
}

export function usageProblem(p: ParsedArgs): string | null {
  if (p.bad !== undefined) return `${p.bad}\n${USAGE}`;
  const recordProblem = recordUsageProblem(p);
  if (recordProblem !== null) return recordProblem;
  if (p.record !== undefined) return null;
  if (p.installed) return installedUsageProblem(p);
  if (p.threshold !== undefined) return `--threshold needs --installed\n${USAGE}`;
  if (p.extension !== undefined) {
    return p.pkg === undefined && p.suite === undefined
      ? null
      : `--extension cannot be combined with --package or --suite\n${USAGE}`;
  }
  return p.pkg === undefined ? USAGE : null;
}
