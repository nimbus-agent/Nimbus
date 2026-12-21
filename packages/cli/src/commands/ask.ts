import type { IPCClient } from "../ipc-client/index.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { gatewayNotRunningMessage } from "../lib/gateway-not-running.ts";
import { readGatewayState } from "../lib/gateway-process.ts";
import { registerInteractiveCliIpcHandlers } from "../lib/interactive-ipc-handlers.ts";
import { createIpcClient, INTERACTIVE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { stripControlChars } from "../lib/strip-control-chars.ts";
import { getCliPlatformPaths } from "../paths.ts";

/** The `agent.invoke` reply this command reads. `agentChoice` is absent from an older gateway. */
type AskResult = {
  reply: string;
  asOfMs?: number;
  agentChoice?: { requested: string; answeredBy: string; known: boolean };
};

/** A gateway answers an unknown `--agent` with its default agent; say so rather than let it pass. */
export function unknownAgentNote(result: AskResult): string | undefined {
  const choice = result.agentChoice;
  if (choice === undefined || choice.known !== false) return undefined;
  const requested = stripControlChars(String(choice.requested));
  const answeredBy = stripControlChars(String(choice.answeredBy));
  return `note: there is no agent named "${requested}"; the default agent (${answeredBy}) answered. Known agents: nimbus, devops, research.\n`;
}

type AskArgs = {
  rest: string[];
  sessionId?: string;
  agent?: string;
  devil?: boolean;
  at?: string;
  /** A computer-use session id the model may drive (I35, OR-MCU-1). */
  computer?: string;
};

type AskFlags = Omit<AskArgs, "rest" | "devil"> & { devil: boolean };

/**
 * The valued flags that must never silently vanish or leak into the question: dropping `--at` would
 * answer from CURRENT data a question that asked for an earlier time, and `--computer` names the
 * computer-use session the model may drive (I35, OR-MCU-1), an id `nimbus computer` printed.
 */
const REQUIRED_VALUE: Readonly<Record<string, { key: "at" | "computer"; missing: string }>> = {
  "--at": {
    key: "at",
    missing: "--at needs a time (e.g. 2026-11-11T09:00, yesterday-09:00, -2h)",
  },
  "--computer": {
    key: "computer",
    missing: "--computer needs the session id `nimbus computer` printed",
  },
};

/** The flags whose value is taken only when one follows. */
const OPTIONAL_VALUE: Readonly<Record<string, "sessionId" | "agent">> = {
  "--session": "sessionId",
  "--agent": "agent",
};

/** Takes the flag at `i` into `flags`; the number of arguments it used, or 0 for a question word. */
function takeAskFlag(flags: AskFlags, args: string[], i: number): number {
  const a = args[i] as string;
  const v = args[i + 1];
  const required = Object.hasOwn(REQUIRED_VALUE, a) ? REQUIRED_VALUE[a] : undefined;
  if (required !== undefined) {
    if (v === undefined || v.trim() === "" || v.startsWith("--")) throw new Error(required.missing);
    flags[required.key] = v;
    return 2;
  }
  const optional = Object.hasOwn(OPTIONAL_VALUE, a) ? OPTIONAL_VALUE[a] : undefined;
  if (optional !== undefined && v !== undefined) {
    flags[optional] = v;
    return 2;
  }
  // A valueless flag: consumed here so it never reaches `rest` and gets joined into the
  // question, which would ask the model to reason about the literal text "--devil".
  if (a === "--devil") {
    flags.devil = true;
    return 1;
  }
  return 0;
}

function parseAskArgs(args: string[]): AskArgs {
  const rest: string[] = [];
  const flags: AskFlags = { devil: false };
  for (let i = 0; i < args.length; i++) {
    const used = takeAskFlag(flags, args, i);
    if (used === 0) rest.push(args[i] as string);
    else i += used - 1;
  }
  const { sessionId, agent, devil, at, computer } = flags;
  if (computer !== undefined && at !== undefined) {
    throw new Error(
      "--computer cannot be combined with --at: a point-in-time answer drives nothing",
    );
  }
  return {
    rest,
    ...(computer === undefined ? {} : { computer }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(agent === undefined ? {} : { agent }),
    ...(devil ? { devil: true } : {}),
    ...(at === undefined ? {} : { at }),
  };
}

/**
 * First line of the gateway's no-LLM message
 * (`NO_LLM_SENTINEL` in gateway/src/engine/gateway-agent-error.ts).
 *
 * Duplicated as a literal because the CLI may not import gateway source, and
 * because the JSON-RPC transport in `@nimbus-dev/client` rejects with a plain
 * Error carrying only the message — the numeric error code never reaches us, so
 * there is nothing else to key on. A gateway-side test pins the constant, so a
 * change there fails before it can silently desync this branch.
 */
const NO_LLM_SENTINEL = "Nimbus needs an LLM for this command.";

function isNoLlmError(e: unknown): boolean {
  return e instanceof Error && e.message.includes(NO_LLM_SENTINEL);
}

/**
 * The real-install "connect something first" pre-check. Prints the onboarding hint and returns
 * `true` when no connector is registered — the caller then stops before `agent.invoke`.
 */
async function reportIfNoConnectors(client: IPCClient): Promise<boolean> {
  const connectors = await client.call<Array<{ serviceId?: string }>>("connector.listStatus", {});
  if (!Array.isArray(connectors) || connectors.length === 0) {
    process.stdout.write(
      [
        "No connectors are registered in the local index yet.",
        "",
        "Authenticate at least one connector, then sync:",
        "  nimbus connector auth github",
        "  nimbus connector auth google",
        "  nimbus connector list",
        "  nimbus connector sync <service>",
        "",
        "Until a connector is registered, searches and agent answers have no cloud data to draw on.",
        "",
      ].join("\n"),
    );
    return true;
  }
  return false;
}

/** The `agent.invoke` params: each optional flag is forwarded only when the user passed it. */
function buildInvokeParams(query: string, parsed: AskArgs): Record<string, unknown> {
  const invokeParams: Record<string, unknown> = {
    input: query,
    // A point-in-time ask is not streamed: an older gateway ignores `at`, and its reply must be withheld
    // (nothing printed, no session turn) once the missing `asOfMs` echo shows it, which streaming cannot do.
    stream: parsed.at === undefined,
  };
  if (parsed.sessionId !== undefined) {
    invokeParams["sessionId"] = parsed.sessionId;
  }
  if (parsed.agent !== undefined) {
    invokeParams["agent"] = parsed.agent;
  }
  if (parsed.devil === true) {
    invokeParams["devil"] = true;
  }
  if (parsed.at !== undefined) {
    invokeParams["at"] = parsed.at;
  }
  if (parsed.computer !== undefined) {
    invokeParams["computerSession"] = parsed.computer;
  }
  return invokeParams;
}

/**
 * The `agent.invoke` catch arm: the gateway's no-LLM answer is printed and sets a non-zero exit
 * code (the caller then stops); every other failure is rethrown unchanged.
 */
function reportNoLlmGuidanceOrRethrow(e: unknown): void {
  if (!isNoLlmError(e)) {
    throw e;
  }
  // Guidance, not a failure report: print it as-is rather than letting the
  // top-level handler render it as `cli.error` with a stack. `ask` is the
  // one command that genuinely cannot degrade — everything else in Nimbus
  // works with no LLM — so the exit code stays non-zero. Printed verbatim in a demo
  // root too: a demo gateway already sends the demo variant (`runAsk` in
  // gateway/src/engine/run-ask.ts), the one source every ask client shares.
  process.stderr.write(`${(e as Error).message}\n`);
  process.exitCode = 1;
}

/**
 * Record the turn in the session: the question always, the reply only when it has text. The reply
 * is read only AFTER the question is recorded.
 */
async function appendSessionTurn(
  client: IPCClient,
  sessionId: string,
  query: string,
  result: { reply: string },
): Promise<void> {
  await client.call("session.append", {
    sessionId,
    chunkText: query,
    role: "user",
  });
  if (typeof result.reply === "string" && result.reply.trim() !== "") {
    await client.call("session.append", {
      sessionId,
      chunkText: result.reply.slice(0, 8000),
      role: "assistant",
    });
  }
}

export async function runAsk(args: string[]): Promise<void> {
  const parsed = parseAskArgs(args);
  const query = parsed.rest.join(" ").trim();
  if (query.length === 0) {
    throw new Error(
      'Usage: nimbus ask [--session <uuid>] [--agent <name>] [--devil] [--at <time>] [--computer <session-id>] "<natural language query>"',
    );
  }

  const paths = getCliPlatformPaths();
  const state = await readGatewayState(paths);
  if (state === undefined) {
    throw new Error(gatewayNotRunningMessage(paths.demo === true));
  }
  if (parsed.computer !== undefined) {
    // Every actuating step asks the person at the terminal that OPENED the session, never this one.
    process.stderr.write(
      `Driving computer-use session ${parsed.computer}: approve each action in the terminal running nimbus computer.\n`,
    );
  }

  // `agent.invoke` below is awaited by the Gateway for the whole run, and the HITL
  // prompt this client registers is answered from inside that pending call.
  const client = createIpcClient(state.socketPath, INTERACTIVE_RPC_TIMEOUT_MS);
  await client.connect();
  // First frame: this turn is the owner's CLI (best-effort; see `declareCliClientKind`).
  await declareCliClientKind(client);
  // The last streamed character: a stream that ends mid-line (the gateway's "_Note: ..._" footer
  // carries no trailing newline) would leave the shell prompt on the same line.
  let lastStreamedChar: string | undefined;
  registerInteractiveCliIpcHandlers(client, (t) => {
    lastStreamedChar = t.at(-1);
  });

  try {
    // In a demo root, `connector auth`/`connector sync` are refused by the gateway (I41 clause 6)
    // and the org is seeded by `nimbus demo`, not by connecting a service — so this real-install
    // hint would name commands the demo gateway refuses, and would fire even on a SEEDED demo
    // index (the seeder writes items directly and never registers a `connector` row). The gateway
    // already decides emptiness by item count and is demo-aware (`engine/run-ask.ts`'s
    // `DEMO_EMPTY_INDEX_GUIDANCE`, wired from `PlatformPaths.demo`, never the env var), so a demo
    // root skips this pre-check entirely and lets `agent.invoke` answer (or refuse) on its own.
    if (paths.demo !== true && (await reportIfNoConnectors(client))) {
      return;
    }

    const invokeParams = buildInvokeParams(query, parsed);
    let result: AskResult;
    try {
      result = await client.call<AskResult>("agent.invoke", invokeParams);
    } catch (e) {
      reportNoLlmGuidanceOrRethrow(e);
      return;
    }
    // An older gateway ignores `at` and answers from CURRENT data: say so and fail, and neither print the
    // reply nor record it in the session, rather than let it pass for a historical one.
    if (parsed.at !== undefined && typeof result.asOfMs !== "number") {
      process.stderr.write(
        "error: this gateway does not support --at; its answer is from CURRENT data, not the time you asked for, so it is not shown\n",
      );
      process.exitCode = 1;
      return;
    }
    if (
      invokeParams["stream"] === true &&
      lastStreamedChar !== undefined &&
      lastStreamedChar !== "\n"
    ) {
      process.stdout.write("\n");
    }
    if (
      invokeParams["stream"] !== true &&
      typeof result.reply === "string" &&
      result.reply.length > 0
    ) {
      process.stdout.write(`\n${result.reply}\n`);
    }
    const agentNote = unknownAgentNote(result);
    if (agentNote !== undefined) process.stderr.write(agentNote);
    if (parsed.sessionId !== undefined) {
      await appendSessionTurn(client, parsed.sessionId, query, result);
    }
  } finally {
    await client.disconnect();
  }
}
