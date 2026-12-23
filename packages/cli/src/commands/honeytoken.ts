import { resolve } from "node:path";
import type { IPCClient } from "../ipc-client/index.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import {
  OWNER_NOT_APPROVED_EXIT,
  OWNER_REFUSED_EXIT,
  ownerNoLine,
  requireOwnerTerminal,
  type TtyState,
} from "../lib/owner-terminal.ts";
import { INTERACTIVE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { type WithGatewayIpcOptions, withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { getCliPlatformPaths } from "../paths.ts";
import { printable } from "./guard-staged.ts";

/**
 * `nimbus honeytoken` (Phase 12 Wave 4): fake credentials in a local file, and where one was seen. The gateway makes
 * the values and writes the file; no value is ever printed or sent here. `ack` asks the person at THIS terminal.
 */

export const HONEYTOKEN_USAGE = [
  "Usage: nimbus honeytoken plant [--file <path>] [--kind github|aws|both]",
  "       nimbus honeytoken list [--json]",
  "       nimbus honeytoken alerts [--all] [--json]",
  "       nimbus honeytoken ack <alert-id>",
  "       nimbus honeytoken remove <id>",
].join("\n");

const DEFAULT_FILE = ".env.local";
const BOUND_NOTE =
  "Nimbus sees a planted credential only when it passes through Nimbus. One that is copied and used elsewhere is not seen, unless it later shows up in something Nimbus indexes.";

type HoneytokenArgs =
  | { sub: "plant"; file: string; kinds: readonly string[] }
  | { sub: "list"; json: boolean }
  | { sub: "alerts"; all: boolean; json: boolean }
  | { sub: "ack"; alertId: number }
  | { sub: "remove"; id: string };

const KINDS: Readonly<Record<string, readonly string[]>> = {
  github: ["github"],
  aws: ["aws"],
  both: ["github", "aws"],
};

function parsePlant(rest: readonly string[]): HoneytokenArgs | undefined {
  let file: string | undefined;
  let kinds: readonly string[] | undefined;
  for (let i = 0; i < rest.length; i += 2) {
    const value = rest[i + 1];
    if (value === undefined || value === "") return undefined;
    if (rest[i] === "--file" && file === undefined) file = value;
    else if (rest[i] === "--kind" && kinds === undefined && Object.hasOwn(KINDS, value)) {
      kinds = KINDS[value];
    } else return undefined;
  }
  return { sub: "plant", file: file ?? DEFAULT_FILE, kinds: kinds ?? ["github", "aws"] };
}

/** The parsed command, or `undefined` for anything else (usage, exit 2). */
export function parseHoneytokenArgv(argv: readonly string[]): HoneytokenArgs | undefined {
  const [sub, ...rest] = argv;
  if (sub === "plant") return parsePlant(rest);
  if (sub === "list" || sub === "alerts") {
    const allowed = sub === "list" ? ["--json"] : ["--json", "--all"];
    if (new Set(rest).size !== rest.length || rest.some((f) => !allowed.includes(f)))
      return undefined;
    const json = rest.includes("--json");
    return sub === "list" ? { sub, json } : { sub, json, all: rest.includes("--all") };
  }
  const only = rest.length === 1 ? (rest[0] ?? "") : "";
  if (sub === "ack" && /^[1-9]\d{0,14}$/.test(only)) return { sub, alertId: Number(only) };
  if (sub === "remove" && /^[0-9a-f]{8}$/.test(only)) return { sub, id: only };
  return undefined;
}

interface Io {
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
}

interface Planted {
  file: string;
  planted: { id: string; kind: string; names: string[] }[];
}

interface Listed {
  detection: string;
  honeytokens: {
    id: string;
    kind: string;
    file: string;
    plantedAt: number;
    lastSeenAt: number | null;
  }[];
}

interface Alerts {
  alerts: {
    id: number;
    honeytokenId: string;
    kind: string;
    file: string;
    place: string;
    detail: string;
    firstSeenAt: number;
    lastSeenAt: number;
    count: number;
    ackedAt: number | null;
  }[];
}

const PLACES: Readonly<Record<string, string>> = {
  action: "in an action",
  code: "in code to run",
  computer: "in a computer action",
  tool_request: "in a generated tool's request",
  ipc: "in a request to the gateway",
  http: "in a request to the HTTP API",
  model: "in a prompt for a remote model",
  child_env: "in a program's environment",
  log: "in a log line",
  index: "in an item from a connected service",
  commit: "in a commit",
};

export const DETECTION_OFF_LINE =
  "Honeytoken detection is OFF: the Vault no longer holds the key the planted ones need. Remove them and plant new ones.";

const time = (ms: number): string => new Date(ms).toLocaleString();

export function renderHoneytokens(r: Listed): string {
  const lines = r.detection === "off" ? [DETECTION_OFF_LINE] : [];
  if (r.honeytokens.length === 0) lines.push("No honeytokens are planted.");
  for (const t of r.honeytokens) {
    const seen = t.lastSeenAt === null ? "never seen" : `last seen ${time(t.lastSeenAt)}`;
    lines.push(`${t.id}  ${t.kind}  ${printable(t.file)}  planted ${time(t.plantedAt)}, ${seen}`);
  }
  return `${lines.join("\n")}\n`;
}

export function renderAlerts(r: Alerts): string {
  if (r.alerts.length === 0) return "No honeytoken alerts.\n";
  const lines = r.alerts.flatMap((a) => [
    `Alert ${String(a.id)}${a.ackedAt === null ? "" : " (acknowledged)"}: the planted ${a.kind} credential ${a.honeytokenId} was seen ${PLACES[a.place] ?? printable(a.place)}`,
    `  where: ${printable(a.detail)}`,
    `  planted in: ${printable(a.file)}`,
    `  seen ${String(a.count)} time${a.count === 1 ? "" : "s"}, first ${time(a.firstSeenAt)}, last ${time(a.lastSeenAt)}`,
  ]);
  if (r.alerts.some((a) => a.ackedAt === null)) {
    lines.push(
      "",
      "Nothing legitimate uses a planted credential: something read that file. If it was not you, run `nimbus panic`. If you know what it was, run `nimbus honeytoken ack <alert-id>`.",
    );
  }
  return `${lines.join("\n")}\n`;
}

async function runAck(alertId: number, c: IPCClient, io: Io): Promise<number> {
  const out = await c.call<{ acknowledged: boolean; reason?: string }>("honeytoken.ack", {
    alertId,
  });
  if (out.acknowledged) {
    io.out(`Alert ${String(alertId)} acknowledged. A new sighting raises a new alert.\n`);
    return 0;
  }
  if (out.reason === "declined" || out.reason === "no_answer") {
    io.err(ownerNoLine(out.reason, "declined; the alert stays open"));
  } else {
    io.err("nimbus: only a person at a terminal can acknowledge an alert; it stays open\n");
  }
  return OWNER_NOT_APPROVED_EXIT;
}

async function runRemove(id: string, c: IPCClient, io: Io): Promise<number> {
  const out = await c.call<{
    file: string;
    removedLines: number;
    keptNames: string[];
    fileProblem?: string;
  }>("honeytoken.remove", { id });
  io.out(`Removed honeytoken ${id}; Nimbus no longer looks for it.\n`);
  const file = printable(out.file);
  if (out.fileProblem !== undefined) {
    io.err(`Its lines could not be taken out of ${file}: ${printable(out.fileProblem)}\n`);
    return 1;
  }
  io.out(`Lines taken out of ${file}: ${String(out.removedLines)}\n`);
  if (out.keptNames.length > 0) {
    io.out(`Left as they are, because their value was changed: ${out.keptNames.join(", ")}\n`);
  }
  return 0;
}

/** Runs one subcommand on a connection; returns the exit code. */
export async function runHoneytokenWithClient(
  args: HoneytokenArgs,
  c: IPCClient,
  io: Io,
  cwd: string,
): Promise<number> {
  await declareCliClientKind(c);
  switch (args.sub) {
    case "plant": {
      const file = resolve(cwd, args.file);
      const out = await c.call<Planted>("honeytoken.plant", { file, kinds: args.kinds });
      for (const t of out.planted) {
        io.out(`Planted ${t.id} (${t.names.join(", ")}) in ${printable(out.file)}\n`);
      }
      io.out(`${BOUND_NOTE}\n`);
      return 0;
    }
    case "list": {
      const out = await c.call<Listed>("honeytoken.list", {});
      io.out(args.json ? `${JSON.stringify(out, null, 2)}\n` : renderHoneytokens(out));
      return 0;
    }
    case "alerts": {
      const out = await c.call<Alerts>("honeytoken.alerts", { all: args.all });
      io.out(args.json ? `${JSON.stringify(out, null, 2)}\n` : renderAlerts(out));
      return 0;
    }
    case "ack":
      return runAck(args.alertId, c, io);
    case "remove":
      return runRemove(args.id, c, io);
  }
}

export interface HoneytokenDeps {
  readonly withIpc?: <T>(
    fn: (c: IPCClient) => Promise<T>,
    opts: WithGatewayIpcOptions,
  ) => Promise<T>;
  readonly io?: Io;
  readonly tty?: TtyState;
  readonly cwd?: string;
}

export async function runHoneytoken(argv: string[], deps: HoneytokenDeps = {}): Promise<void> {
  const io: Io = deps.io ?? {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  };
  const args = parseHoneytokenArgv(argv);
  if (args === undefined) {
    io.err(`${HONEYTOKEN_USAGE}\n`);
    process.exitCode = OWNER_REFUSED_EXIT;
    return;
  }
  const setExitCode = (code: number): void => {
    process.exitCode = code;
  };
  const tty = deps.tty === undefined ? {} : { tty: deps.tty };
  if (
    args.sub === "ack" &&
    !requireOwnerTerminal("nimbus honeytoken ack", { err: io.err, setExitCode }, tty)
  ) {
    return;
  }
  const withIpc =
    deps.withIpc ??
    (<T>(fn: (c: IPCClient) => Promise<T>, opts: WithGatewayIpcOptions) =>
      withGatewayIpc(fn, getCliPlatformPaths(), opts));
  // `ack` waits for a person, and only a person's own answer counts.
  const opts: WithGatewayIpcOptions =
    args.sub === "ack"
      ? { consent: { kind: "human" }, requestTimeoutMs: INTERACTIVE_RPC_TIMEOUT_MS }
      : {};
  try {
    const cwd = deps.cwd ?? process.cwd();
    const code = await withIpc((c) => runHoneytokenWithClient(args, c, io, cwd), opts);
    if (code !== 0) setExitCode(code);
  } catch (e) {
    io.err(`nimbus honeytoken: ${e instanceof Error ? e.message : String(e)}\n`);
    setExitCode(1);
  }
}
