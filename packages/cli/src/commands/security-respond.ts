import type { IPCClient } from "../ipc-client/index.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { isConsentShortcut } from "../lib/owner-terminal.ts";
import { BATCH_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { stripTerminalText } from "../lib/strip-terminal-text.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { getCliBasePaths } from "../paths.ts";

/**
 * `nimbus security respond <change> <target>` (Phase 12 Wave 3): suspend an Okta account or lift its suspension, or
 * resolve or close a FireHydrant incident. The gateway reads the state now and shows it in the approval prompt; only
 * a person's yes at THIS terminal sends the change, for Okta with the account's login typed.
 */
export const RESPOND_USAGE =
  "Usage: nimbus security respond suspend|unsuspend <okta user id> --login <login> [--json]\n" +
  "       nimbus security respond resolve|close <firehydrant incident id> [--json]\n" +
  "  --login <login>  the account's Okta login; refused when the id is another account's\n" +
  "Needs a terminal: you approve the change at the prompt, which shows the state now.";

export const RESPOND_YES_REFUSAL =
  "nimbus security respond takes no --yes and no scripted consent: a person approves each change at the prompt. Nothing was sent.";

export const RESPOND_TTY_REFUSAL =
  "This needs an interactive terminal (TTY): the approval prompt is answered by you, at this terminal. Nothing was sent to the gateway.";

const CHANGES: ReadonlySet<string> = new Set(["suspend", "unsuspend", "resolve", "close"]);

export interface RespondArgs {
  readonly change: string;
  readonly target: string;
  readonly login?: string;
  readonly json: boolean;
}

interface RespondWords {
  readonly words: readonly string[];
  readonly login: string | undefined;
  readonly json: boolean;
}

/** Separates the options from the positional words; the first bad option is the error. */
function readRespondWords(argv: readonly string[]): RespondWords | { error: string } {
  const words: string[] = [];
  let login: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] as string;
    if (a === "--json") {
      json = true;
    } else if (a === "--login") {
      if (login !== undefined) return { error: "--login given twice" };
      i += 1;
      login = argv[i];
      if (login === undefined) return { error: "--login needs a value" };
    } else if (a.startsWith("-")) {
      return { error: `unknown option ${a}` };
    } else {
      words.push(a);
    }
  }
  return { words, login, json };
}

/** The parsed command, or `{ error }` for a usage error. */
export function parseRespondArgs(argv: readonly string[]): RespondArgs | { error: string } {
  if (argv.some(isConsentShortcut)) return { error: RESPOND_YES_REFUSAL };
  const read = readRespondWords(argv);
  if ("error" in read) return read;
  const { words, login, json } = read;
  const [change, target, extra] = words;
  if (change === undefined || target === undefined) {
    return { error: "a change and its target are required" };
  }
  if (extra !== undefined) return { error: `unexpected argument ${extra}` };
  if (!CHANGES.has(change)) return { error: `unknown change ${change}` };
  return { change, target, ...(login === undefined ? {} : { login }), json };
}

interface RespondReply {
  readonly outcome: "executed" | "rejected" | "refused";
  readonly target: string;
  readonly actionType: string;
  readonly reason?: string;
  readonly status?: "unconfirmed";
  readonly note?: string;
}

type Tty = { readonly stdin: boolean; readonly stdout: boolean };
type Sink = { out(s: string): void; err(s: string): void };

function report(r: RespondReply, sink: Sink): void {
  const clean = (s: string): string => stripTerminalText(s);
  const what = `${clean(r.actionType)} on ${clean(r.target)}`;
  if (r.outcome !== "executed") {
    const lead = r.outcome === "rejected" ? "Not sent" : "Refused (nothing was sent)";
    sink.err(`${lead}: ${clean(r.reason ?? "no reason given")}\n`);
    return;
  }
  if (r.status === undefined) sink.out(`Done: ${what}.\n`);
  else {
    sink.err(
      `Sent, but not confirmed: ${what}. A read after the change did not show it; check it there.\n`,
    );
  }
  if (r.note !== undefined) sink.out(`${clean(r.note)}\n`);
}

/** Runs one change on a connected client. The prompt it waits on is answered at this terminal. */
export async function runRespondWith(
  c: Pick<IPCClient, "call">,
  a: RespondArgs,
  sink: Sink,
): Promise<number> {
  const { json, ...params } = a;
  try {
    await declareCliClientKind(c);
    const r = await c.call<RespondReply>("security.respond", params);
    if (json) sink.out(`${JSON.stringify(r)}\n`);
    else report(r, sink);
    return r.outcome === "executed" && r.status === undefined ? 0 : 1;
  } catch (e) {
    sink.err(`${stripTerminalText(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  }
}

export interface RespondDeps {
  readonly sink: Sink;
  readonly tty: Tty;
  readonly connect: (run: (c: Pick<IPCClient, "call">) => Promise<number>) => Promise<number>;
}

function liveDeps(): RespondDeps {
  return {
    sink: { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) },
    tty: { stdin: process.stdin.isTTY === true, stdout: process.stdout.isTTY === true },
    // The long budget waits on the owner; `human` ignores NIMBUS_SCRIPT_CONSENT_SOURCE.
    connect: (run) =>
      withGatewayIpc(run, getCliBasePaths(), {
        consent: { kind: "human" },
        requestTimeoutMs: BATCH_RPC_TIMEOUT_MS,
      }),
  };
}

/** `nimbus security respond …`: the exit code (2 for a usage error or no terminal). */
export async function runSecurityRespondCommand(
  argv: readonly string[],
  deps: RespondDeps = liveDeps(),
): Promise<number> {
  const a = parseRespondArgs(argv);
  if ("error" in a) {
    deps.sink.err(`${a.error}\n${RESPOND_USAGE}\n`);
    return 2;
  }
  if (!(deps.tty.stdin && deps.tty.stdout)) {
    deps.sink.err(`${RESPOND_TTY_REFUSAL}\n`);
    return 2;
  }
  return deps.connect((c) => runRespondWith(c, a, deps.sink));
}
