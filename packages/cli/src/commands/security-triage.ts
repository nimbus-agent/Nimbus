import type { IPCClient } from "../ipc-client/index.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { BATCH_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { stripTerminalText } from "../lib/strip-terminal-text.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { getCliPlatformPaths } from "../paths.ts";

/**
 * `nimbus security triage <finding> <verb>` (Phase 12 slice 5): triage one finding in its scanner
 * (Semgrep, SonarQube, GitGuardian). The gateway reads the finding's current state from the vendor,
 * shows it in the approval prompt, and sends the write only on a person's yes at THIS terminal: no
 * `--yes`, no scripted consent, and no terminal means no call at all. `<finding>` is an item id from
 * the brief (`nimbus security`'s line, or `itemIds` in its `--json`), `item:<id>`, or a `groupKey` with
 * exactly one triageable member. Undoing a triage is another triage (for example `reopen`), approved
 * the same way.
 */

export const TRIAGE_USAGE =
  "Usage: nimbus security triage <finding> <suppress|review|resolve|reopen> [--reason <r>] [--resolution <safe|fixed|acknowledged>] [--revoked yes|no] [--note <text>] [--json]\n" +
  "  <finding>      an item id from `nimbus security` (e.g. semgrep:123), item:<id>, or a group key with one triageable member\n" +
  "  suppress       Semgrep: ignored (--reason optional); SonarQube issue: --reason false_positive|accepted;\n" +
  "                 SonarQube hotspot: reviewed, safe; GitGuardian: ignored (--reason test_credential|false_positive|low_risk|invalid)\n" +
  "  review         Semgrep: reviewing; SonarQube hotspot: reviewed with --resolution\n" +
  "  resolve        Semgrep: fixing; SonarQube hotspot: reviewed, fixed; GitGuardian: resolved with --revoked yes|no\n" +
  "  reopen         put the finding back to open in its scanner\n" +
  "  --note <text>  posted to the scanner with the change, as written (never cut)\n" +
  "Needs a terminal: you approve the change at the prompt, which shows the finding's current state.";

export const TRIAGE_YES_REFUSAL =
  "nimbus security triage takes no --yes and no scripted consent: a person approves each triage at the prompt. Nothing was sent.";

export const TRIAGE_TTY_REFUSAL =
  "Triaging a finding needs an interactive terminal (TTY): the approval prompt is answered by you, at this terminal. Nothing was sent to the gateway.";

const VERBS: ReadonlySet<string> = new Set(["suppress", "review", "resolve", "reopen"]);
const RESOLUTIONS: ReadonlySet<string> = new Set(["safe", "fixed", "acknowledged"]);

export interface TriageArgs {
  readonly finding: string;
  readonly verb: "suppress" | "review" | "resolve" | "reopen";
  readonly reason?: string;
  readonly resolution?: "safe" | "fixed" | "acknowledged";
  readonly revoked?: boolean;
  readonly note?: string;
  readonly json: boolean;
}

/** `--yes`, `-y` and any spelling of `--script-consent-source`: a person approves, nothing else. */
export function isConsentShortcut(a: string): boolean {
  return a === "--yes" || a === "-y" || a.startsWith("--script-consent-source");
}

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--reason",
  "--resolution",
  "--revoked",
  "--note",
]);

type Scan = { words: string[]; values: Map<string, string>; json: boolean };

/** The positional words and the flag values; a string is a usage error. */
function scan(argv: readonly string[]): Scan | string {
  const s: Scan = { words: [], values: new Map(), json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] as string;
    if (a === "--json") {
      if (s.json) return "--json given twice";
      s.json = true;
    } else if (VALUE_FLAGS.has(a)) {
      const v = argv[i + 1];
      if (v === undefined) return `${a} needs a value`;
      if (s.values.has(a)) return `${a} given twice`;
      s.values.set(a, v);
      i += 1;
    } else if (a.startsWith("-")) {
      return `unknown option ${a}`;
    } else {
      s.words.push(a);
    }
  }
  return s;
}

function revokedOf(v: string | undefined): boolean | undefined | string {
  if (v === undefined) return undefined;
  if (v === "yes") return true;
  if (v === "no") return false;
  return "--revoked takes yes or no";
}

/** The parsed command, or `{ error }` for a usage error (the caller prints it with the usage). */
export function parseTriageArgs(argv: readonly string[]): TriageArgs | { error: string } {
  if (argv.some(isConsentShortcut)) return { error: TRIAGE_YES_REFUSAL };
  const s = scan(argv);
  if (typeof s === "string") return { error: s };
  const [finding, verb, ...extra] = s.words;
  if (finding === undefined || verb === undefined)
    return { error: "a finding and a verb are required" };
  if (extra.length > 0) return { error: `unexpected argument ${extra[0] as string}` };
  if (!VERBS.has(verb)) return { error: `unknown verb ${verb}` };
  const resolution = s.values.get("--resolution");
  if (resolution !== undefined && !RESOLUTIONS.has(resolution)) {
    return { error: "--resolution takes safe, fixed or acknowledged" };
  }
  const revoked = revokedOf(s.values.get("--revoked"));
  if (typeof revoked === "string") return { error: revoked };
  const reason = s.values.get("--reason");
  const note = s.values.get("--note");
  return {
    finding,
    verb: verb as TriageArgs["verb"],
    ...(reason === undefined ? {} : { reason }),
    ...(resolution === undefined
      ? {}
      : { resolution: resolution as "safe" | "fixed" | "acknowledged" }),
    ...(revoked === undefined ? {} : { revoked }),
    ...(note === undefined ? {} : { note }),
    json: s.json,
  };
}

type Tty = { readonly stdin: boolean; readonly stdout: boolean };
type Sink = { out(s: string): void; err(s: string): void };

interface TriageReply {
  readonly outcome: "executed" | "rejected" | "refused";
  readonly finding: string;
  readonly actionType: string | null;
  readonly reason?: string;
  readonly partial?: string;
}

function paramsOf(a: TriageArgs): Record<string, unknown> {
  return {
    finding: a.finding,
    verb: a.verb,
    ...(a.reason === undefined ? {} : { reason: a.reason }),
    ...(a.resolution === undefined ? {} : { resolution: a.resolution }),
    ...(a.revoked === undefined ? {} : { revoked: a.revoked }),
    ...(a.note === undefined ? {} : { note: a.note }),
  };
}

function report(r: TriageReply, sink: Sink): number {
  const clean = (s: string | null | undefined): string => stripTerminalText(s ?? "");
  if (r.outcome === "executed") {
    sink.out(`Done: ${clean(r.actionType)} on ${clean(r.finding)}.\n`);
    if (r.partial !== undefined) {
      sink.err(`The status changed, but the note was not posted (${clean(r.partial)}).\n`);
    }
    return 0;
  }
  const why = clean(r.reason ?? "no reason given");
  sink.err(
    r.outcome === "rejected" ? `Not sent: ${why}\n` : `Refused (nothing was sent): ${why}\n`,
  );
  return 1;
}

/** Runs one triage on a connected client. The prompt it waits on is answered at this terminal. */
export async function runTriageWith(
  c: Pick<IPCClient, "call">,
  a: TriageArgs,
  sink: Sink,
  tty: Tty,
): Promise<number> {
  if (!(tty.stdin && tty.stdout)) {
    sink.err(`${TRIAGE_TTY_REFUSAL}\n`);
    return 2;
  }
  try {
    await declareCliClientKind(c);
    const r = await c.call<TriageReply>("security.triage", paramsOf(a));
    if (a.json) {
      sink.out(`${JSON.stringify(r)}\n`);
      return r.outcome === "executed" ? 0 : 1;
    }
    return report(r, sink);
  } catch (e) {
    sink.err(`${stripTerminalText(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  }
}

/** `nimbus security triage …`: the exit code (2 for a usage error or no terminal). */
export async function runSecurityTriageCommand(argv: readonly string[]): Promise<number> {
  const a = parseTriageArgs(argv);
  if ("error" in a) {
    process.stderr.write(`${a.error}\n${TRIAGE_USAGE}\n`);
    return 2;
  }
  const sink: Sink = {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  };
  const tty = { stdin: process.stdin.isTTY === true, stdout: process.stdout.isTTY === true };
  // Refuse before connecting: no terminal, no prompt, so nothing to ask the gateway.
  if (!(tty.stdin && tty.stdout)) return runTriageWith({ call: neverCalled }, a, sink, tty);
  // The call waits on the owner's prompt: the long budget, and a consent handler that ignores
  // NIMBUS_SCRIPT_CONSENT_SOURCE (only a person answers).
  return withGatewayIpc((c) => runTriageWith(c, a, sink, tty), getCliPlatformPaths(), {
    consent: { kind: "human" },
    requestTimeoutMs: BATCH_RPC_TIMEOUT_MS,
  });
}

function neverCalled<T>(): Promise<T> {
  return Promise.reject(new Error("no terminal: the gateway is not called"));
}
