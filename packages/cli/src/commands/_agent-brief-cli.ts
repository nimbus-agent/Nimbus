import {
  type BriefTextFormat,
  formatBriefText,
  isBriefTextFormat,
} from "../format/slack-markdown.ts";
import type { IPCClient } from "../ipc-client/index.ts";
import { briefTextFor } from "../lib/agent-brief-render.ts";
import { withAgentBrief } from "../lib/agent-cli-dispatcher.ts";

/** Reads the value following a `--flag`, rejecting empty / another-flag values. Shared by agent CLIs. */
export function flagValue(args: string[], i: number, flag: string): string {
  const v = args[i + 1];
  if (typeof v !== "string" || v.trim().length === 0 || v.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return v.trim();
}

/**
 * The flags every pasteable-brief command (`changelog`, `standup`, `oncall`) shares, exactly as
 * typed. `since` stays a string: each command converts it itself — only `oncall` also bounds it
 * locally (`changelog` and `standup` leave the 90d bound to the gateway) — and `oncall` must
 * refuse an `--incident`/`--service` pair BEFORE it reports a bad duration.
 */
export type BriefCommandFlags<V extends string, B extends string = never> = {
  since: string;
  format: BriefTextFormat;
  json: boolean;
  /** The command's own value flags, keyed by flag name (`"--service"`); absent when not given. */
  values: Partial<Record<V, string>>;
  /** The command's own on/off flags that were given. */
  switches: ReadonlySet<B>;
};

export type BriefCommandFlagSpec<V extends string, B extends string = never> = {
  /** Appended to every refusal, and thrown on its own for `--help` / `-h`. */
  usage: string;
  /** `--since` when the flag is not given. */
  defaultSince: string;
  /** The command's own value flags, each consuming the next argument (`flagValue`). */
  valueFlags: readonly V[];
  /** The command's own flags without a value. */
  booleanFlags?: readonly B[];
};

/** `--format`'s value — refused, with the usage text, unless it names a known format. */
function parseBriefFormat(raw: string, usage: string): BriefTextFormat {
  if (!isBriefTextFormat(raw)) {
    throw new Error(`--format must be one of markdown, slack, plain (got: ${raw})\n${usage}`);
  }
  return raw;
}

/** Whether `a` is one of the command's own flags in `flags`, as a type guard. */
function isOwnFlag<V extends string>(flags: readonly V[], a: string | undefined): a is V {
  const declared: readonly (string | undefined)[] = flags;
  return declared.includes(a);
}

/**
 * Walk a pasteable-brief command's argv once: `--json`, `--since <duration>`,
 * `--format markdown|slack|plain`, `--help`/`-h`, and the command's own value flags. An unknown
 * `--flag` or a positional argument is REFUSED with the usage text rather than ignored: silently
 * dropping `--sicne 7d` would print a one-day brief to a user who believes they asked for a week.
 */
export function scanBriefCommandFlags<V extends string = never, B extends string = never>(
  args: string[],
  spec: BriefCommandFlagSpec<V, B>,
): BriefCommandFlags<V, B> {
  let since = spec.defaultSince;
  let format: BriefTextFormat = "markdown";
  let json = false;
  const values: Partial<Record<V, string>> = {};
  const switches = new Set<B>();
  const booleanFlags = spec.booleanFlags ?? [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") {
      json = true;
    } else if (a === "--since") {
      since = flagValue(args, i, "--since");
      i += 1;
    } else if (a === "--format") {
      format = parseBriefFormat(flagValue(args, i, "--format"), spec.usage);
      i += 1;
    } else if (a === "--help" || a === "-h") {
      throw new Error(spec.usage);
    } else if (isOwnFlag(booleanFlags, a)) {
      switches.add(a);
    } else if (isOwnFlag(spec.valueFlags, a)) {
      values[a] = flagValue(args, i, a);
      i += 1;
    } else if (a?.startsWith("--")) {
      throw new Error(`Unknown flag: ${a}\n${spec.usage}`);
    } else {
      throw new Error(`Unexpected argument: ${String(a)}\n${spec.usage}`);
    }
  }

  return { since, format, json, values, switches };
}

/**
 * A pasteable-brief command's output: `--json` prints the structured findings verbatim; otherwise
 * the brief's own Markdown goes through the `--format` transform. Never ANSI — `markdown`/`slack`/
 * `plain` are all colorless text, so there is nothing for NO_COLOR to strip.
 */
export function writeBriefOutput(
  brief: string,
  findings: unknown,
  opts: { json: boolean; format: BriefTextFormat },
): void {
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(findings, null, 2)}\n`);
    return;
  }
  // These transforms operate on the Markdown the brief already rendered — synthesis may have
  // rewritten it into prose, and re-deriving output from `findings` here would silently discard
  // that prose. See `format/slack-markdown.ts`.
  process.stdout.write(`${formatBriefText(brief, opts.format)}\n`);
}

/**
 * What a command on {@link runAgentBriefCli} says about itself. Each is a thin parse plus that one
 * call; the connection, the wait for its own brief and the exit codes (1 = no gateway, 2 = agent
 * error / malformed payload) are `withAgentBrief`'s.
 */
export type AgentBriefCliSpec<TFindings> = {
  /** Agent kind; drives the `agents.<kind>` IPC method + `<kind>.brief*` notifications. */
  kind: string;
  /** Runtime guard validating the `findings` payload of `<kind>.briefReady`. */
  guard: (x: unknown) => x is TFindings;
  /** Whether to print structured JSON findings (`true`) or the Markdown brief (`false`). */
  json: boolean;
  /** Params forwarded verbatim to the `agents.<kind>` IPC call. */
  params: Record<string, unknown>;
  /** How long to wait for the brief (ms), where a person must answer first (preflight). */
  timeoutMs?: number;
  /** Invoked with the typed findings before output — lets a command set its own exit code. */
  onResult?: (findings: TFindings) => void;
  /**
   * Runs after connect, BEFORE the brief-notification timer is armed. Used by
   * `glossary --refresh` to drive a pass that can take minutes, which the
   * brief's own timeout must not count.
   */
  beforeCall?: (client: IPCClient) => Promise<void>;
};

/** Run one agent command: its findings to `onResult`, then the brief (or `--json` findings) to stdout. */
export async function runAgentBriefCli<TFindings>(
  spec: AgentBriefCliSpec<TFindings>,
): Promise<void> {
  await withAgentBrief(
    {
      agentName: spec.kind,
      callParams: spec.params,
      guard: spec.guard,
      timeoutMs: spec.timeoutMs,
      beforeCall: spec.beforeCall,
    },
    ({ brief, findings }, demo) => {
      spec.onResult?.(findings);
      const text = spec.json ? JSON.stringify(findings, null, 2) : briefTextFor(brief, { demo });
      process.stdout.write(`${text}\n`);
    },
  );
}
