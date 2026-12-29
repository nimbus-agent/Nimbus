import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";

import type { IPCClient } from "../ipc-client/index.ts";
import { appendSessionTurn } from "../lib/append-session-turn.ts";
import { gatewayNotRunningMessage } from "../lib/gateway-not-running.ts";
import type { CliBasePaths } from "../paths.ts";

export interface ReplGatewayState {
  readonly socketPath: string;
  readonly pid?: number;
}

export interface ReplCoreDeps {
  readonly readGatewayState: (paths: CliBasePaths) => Promise<ReplGatewayState | undefined>;
  readonly getCliBasePaths: () => CliBasePaths;
  readonly makeClient: (socketPath: string) => IPCClient;
  /** They print an answer while it streams; `onText` is told each piece they printed. */
  readonly registerHandlers: (client: IPCClient, onText: (text: string) => void) => void;
  /** Sent as the connection's first frame (`declareCliClientKind` in production; best-effort). */
  readonly declareKind: (client: IPCClient) => Promise<void>;
}

export function parseReplArgs(args: string[]): { sessionId: string | undefined } {
  let sessionId: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--session" && args[i + 1] !== undefined) {
      sessionId = args[i + 1];
      i += 1;
    }
  }
  return { sessionId };
}

export async function runReplTurn(
  client: IPCClient,
  q: string,
  sessionId: string | undefined,
  write: (s: string) => void,
  /** The last character of the answer that streaming has printed, if it printed any. */
  lastStreamed: () => string | undefined = () => undefined,
): Promise<string> {
  const invokeParams: Record<string, unknown> = {
    input: q,
    stream: true,
  };
  if (sessionId !== undefined) {
    invokeParams["sessionId"] = sessionId;
  }
  const result = await client.call<{ reply: string; turnSaved?: boolean }>(
    "agent.invoke",
    invokeParams,
  );
  const last = lastStreamed();
  if (last !== undefined) {
    if (last !== "\n") write("\n");
  } else if (typeof result.reply === "string" && result.reply.length > 0) {
    write(`\n${result.reply}\n`);
  }
  if (sessionId !== undefined) {
    await appendSessionTurn(client, sessionId, q, result);
  }
  return typeof result.reply === "string" ? result.reply : "";
}

export async function loadReplPreconditions(
  args: string[],
  deps: ReplCoreDeps,
): Promise<{ socketPath: string; sessionId: string | undefined }> {
  const { sessionId } = parseReplArgs(args);
  const paths = deps.getCliBasePaths();
  const state = await deps.readGatewayState(paths);
  if (state === undefined) {
    throw new Error(gatewayNotRunningMessage(paths.demo === true));
  }
  return { socketPath: state.socketPath, sessionId };
}

export async function runRepl(
  args: string[],
  deps: ReplCoreDeps,
  makeInterface: typeof createInterface = createInterface,
): Promise<void> {
  const { socketPath, sessionId } = await loadReplPreconditions(args, deps);

  const client = deps.makeClient(socketPath);
  await client.connect();
  await deps.declareKind(client);
  let lastStreamed: string | undefined;
  deps.registerHandlers(client, (text) => {
    lastStreamed = text.at(-1);
  });

  const rl = makeInterface({ input, output, terminal: true });
  try {
    output.write("Nimbus REPL — type a message, or exit / quit to leave.\n");
    for (;;) {
      const line = await rl.question("nimbus> ");
      const q = line.trim();
      if (q === "" || q === "exit" || q === "quit") {
        break;
      }
      lastStreamed = undefined;
      const write = (s: string): unknown => output.write(s);
      await runReplTurn(client, q, sessionId, write, () => lastStreamed); // NOSONAR S9382: interactive REPL — the next line is read only after this turn's reply has printed
    }
  } finally {
    rl.close();
    await client.disconnect();
  }
}
