import type { IPCClient } from "../ipc-client/index.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { CLI_REFERENCE_URL } from "../lib/docs-links.ts";
import { readRegularFileBounded } from "../lib/read-regular-file-bounded.ts";
import { BATCH_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { stripTerminalText } from "../lib/strip-terminal-text.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { getCliPlatformPaths } from "../paths.ts";
import { isConsentShortcut } from "./security-triage.ts";

/**
 * `nimbus cost budget create <service> --file <budget.json>` and `nimbus cost anomaly answer <id> <answer>`: the cost
 * writes no model, agent, workflow or rule can start. The gateway shows what will be sent in the approval prompt; only a
 * person at THIS terminal approves it, for a budget by typing its confirm text.
 */
export const OWNER_WRITE_USAGE =
  "Usage: nimbus cost budget create <service> --file <budget.json> [--json]\n" +
  "       nimbus cost anomaly answer <CloudHealth anomaly id> yes|no|expected [--json]\n" +
  "  <service>  aws, azure, gcp, vantage, kubecost, cloudzero, datadog, cloudhealth or flexera\n" +
  `  --file     a JSON object with the fields of that service's budget (${CLI_REFERENCE_URL} lists them)\n` +
  '  answers    in CloudHealth\'s words: yes "the anomaly was expected", no "this was an unexpected anomaly",\n' +
  '             expected "no, this was an expected anomaly". CloudHealth has no way to take one back.\n' +
  "Needs a terminal: you approve the change at the prompt, which shows what will be sent.";

export const OWNER_WRITE_YES_REFUSAL =
  "This command takes no --yes and no scripted consent: a person approves each change at the prompt. Nothing was sent.";

export const OWNER_WRITE_TTY_REFUSAL =
  "This needs an interactive terminal (TTY): the approval prompt is answered by you, at this terminal. Nothing was sent to the gateway.";

/** The gateway refuses a larger one too. */
const FILE_MAX_BYTES = 256 * 1024;
const ANSWERS: Readonly<Record<string, string>> = { yes: "YES", no: "NO", expected: "EXPECTED" };

export type OwnerWriteArgs =
  | {
      readonly kind: "budget";
      readonly service: string;
      readonly file: string;
      readonly json: boolean;
    }
  | {
      readonly kind: "anomaly";
      readonly anomalyId: string;
      readonly answer: string;
      readonly json: boolean;
    };

interface Words {
  readonly words: readonly string[];
  readonly file: string | undefined;
  readonly json: boolean;
}

function scan(argv: readonly string[]): Words | { error: string } {
  const words: string[] = [];
  let file: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] as string;
    if (a === "--json") {
      json = true;
    } else if (a === "--file") {
      if (file !== undefined) return { error: "--file given twice" };
      i += 1;
      file = argv[i];
      if (file === undefined || file === "") return { error: "--file needs a path" };
    } else if (a.startsWith("-")) {
      return { error: `unknown option ${a}` };
    } else {
      words.push(a);
    }
  }
  return { words, file, json };
}

/** The parsed command, `argv` starting at `budget` or `anomaly`, or `{ error }` for a usage error. */
export function parseOwnerWriteArgs(argv: readonly string[]): OwnerWriteArgs | { error: string } {
  if (argv.some(isConsentShortcut)) return { error: OWNER_WRITE_YES_REFUSAL };
  const s = scan(argv);
  if ("error" in s) return s;
  const [noun, verb, target, answer, extra] = s.words;
  if (noun === "budget") {
    if (verb !== "create" || target === undefined) {
      return { error: "nimbus cost budget takes: create <service> --file <budget.json>" };
    }
    if (answer !== undefined) return { error: `unexpected argument ${answer}` };
    if (s.file === undefined) return { error: "--file is required" };
    return { kind: "budget", service: target, file: s.file, json: s.json };
  }
  if (verb !== "answer" || target === undefined || answer === undefined) {
    return { error: "nimbus cost anomaly takes: answer <anomaly id> yes|no|expected" };
  }
  if (extra !== undefined) return { error: `unexpected argument ${extra}` };
  if (s.file !== undefined) return { error: "--file is only for a budget" };
  if (!Object.hasOwn(ANSWERS, answer)) return { error: `unknown answer ${answer}` };
  return { kind: "anomaly", anomalyId: target, answer: ANSWERS[answer] as string, json: s.json };
}

/** The JSON object in `file`, or `{ error }`. */
function budgetOf(file: string): { input: object } | { error: string } {
  const read = readRegularFileBounded(file, FILE_MAX_BYTES);
  if (!read.ok) return { error: `${file}: ${read.why}` };
  let value: unknown;
  try {
    value = JSON.parse(read.bytes.toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    return { error: `${file}: not valid JSON` };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { error: `${file}: must hold one JSON object` };
  }
  return { input: value };
}

interface OwnerWriteReply {
  readonly outcome: "executed" | "rejected" | "refused";
  readonly actionType: string;
  readonly target: string;
  readonly reason?: string;
  readonly created?: string;
}

type Sink = { out(s: string): void; err(s: string): void };

function report(r: OwnerWriteReply, sink: Sink): void {
  if (r.outcome !== "executed") {
    const lead = r.outcome === "rejected" ? "Not sent" : "Refused (nothing was sent)";
    sink.err(`${lead}: ${stripTerminalText(r.reason ?? "no reason given")}\n`);
    return;
  }
  sink.out(`Done: ${stripTerminalText(r.actionType)} on ${stripTerminalText(r.target)}.\n`);
  if (r.created !== undefined) sink.out(`New budget: ${stripTerminalText(r.created)}\n`);
}

type Client = Pick<IPCClient, "call">;

async function sendWith(c: Client, params: object, json: boolean, sink: Sink): Promise<number> {
  try {
    await declareCliClientKind(c);
    const r = await c.call<OwnerWriteReply>("cost.ownerWrite", params);
    if (json) sink.out(`${JSON.stringify(r)}\n`);
    else report(r, sink);
    return r.outcome === "executed" ? 0 : 1;
  } catch (e) {
    sink.err(`${stripTerminalText(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  }
}

/** The long budget waits on the owner; `human` ignores NIMBUS_SCRIPT_CONSENT_SOURCE. */
export const OWNER_WRITE_CONNECTION = {
  consent: { kind: "human" },
  requestTimeoutMs: BATCH_RPC_TIMEOUT_MS,
} as const;

export interface OwnerWriteDeps {
  readonly sink: Sink;
  readonly tty: { readonly stdin: boolean; readonly stdout: boolean };
  readonly connect: (
    run: (c: Client) => Promise<number>,
    options: typeof OWNER_WRITE_CONNECTION,
  ) => Promise<number>;
}

function liveDeps(): OwnerWriteDeps {
  return {
    sink: { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) },
    tty: { stdin: process.stdin.isTTY === true, stdout: process.stdout.isTTY === true },
    connect: (run, options) => withGatewayIpc(run, getCliPlatformPaths(), options),
  };
}

/** `nimbus cost budget …` and `nimbus cost anomaly …`: the exit code (2 when nothing could be asked). */
export async function runCostOwnerWriteCommand(
  argv: readonly string[],
  deps: OwnerWriteDeps = liveDeps(),
): Promise<number> {
  const { sink, tty } = deps;
  const a = parseOwnerWriteArgs(argv);
  if ("error" in a) {
    sink.err(`${stripTerminalText(a.error)}\n${OWNER_WRITE_USAGE}\n`);
    return 2;
  }
  if (!(tty.stdin && tty.stdout)) {
    sink.err(`${OWNER_WRITE_TTY_REFUSAL}\n`);
    return 2;
  }
  let params: object;
  if (a.kind === "anomaly") {
    params = { change: "anomaly.answer", anomalyId: a.anomalyId, answer: a.answer };
  } else {
    const budget = budgetOf(a.file);
    if ("error" in budget) {
      sink.err(`${stripTerminalText(budget.error)}. Nothing was sent.\n`);
      return 2;
    }
    params = { change: "budget.create", service: a.service, input: budget.input };
  }
  return deps.connect((c) => sendWith(c, params, a.json, sink), OWNER_WRITE_CONNECTION);
}
