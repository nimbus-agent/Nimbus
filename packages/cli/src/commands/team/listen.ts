/**
 * `nimbus team listen`: every question a colleague or the chat bot sends, one at a time (two on the
 * screen would share a keypress). The gateway keeps what waits, so questions from before the start are
 * asked too.
 */
import { confirm, isCancel } from "@clack/prompts";
import { isNamespaceNotFound } from "../../lib/feature-not-configured.ts";
import { localClock } from "../../lib/local-time.ts";
import { WHY_NOT_WAITING } from "../../lib/say-not-waiting.ts";
import { stripTerminalText } from "../../lib/strip-terminal-text.ts";
import { asRecord } from "../as-record.ts";
import { askerOf, REQUEST_KINDS, type RequestKind } from "./request-kinds.ts";
import type { TeamClient, TeamRpcClient } from "./types.ts";

/** Nobody reads a question faster than this: the key was meant for the one before. */
const TOO_QUICK_MS = 500;

/** The part of the connection that listening needs. */
export type ListenClient = Pick<TeamClient, "call" | "onNotification" | "onClose">;

/** The terminal, injected so that a test can be the person. */
export interface ListenScreen {
  /** One yes/no question; resolves to a cancel value on Esc, and when `signal` fires. */
  readonly confirm: (opts: {
    message: string;
    initialValue: boolean;
    signal: AbortSignal;
  }) => Promise<boolean | symbol>;
  readonly isCancel: (answer: unknown) => boolean;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly nowMs: () => number;
  /** How often to ask whether the question on the screen still waits: it can be answered elsewhere. */
  readonly lookAgainMs: number;
}

const TERMINAL: ListenScreen = {
  confirm,
  isCancel,
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  nowMs: Date.now,
  lookAgainMs: 1_000,
};

interface TeamRequest {
  readonly id: string;
  readonly kind: RequestKind;
  readonly params: Record<string, unknown>;
  /** When the gateway stops waiting for it; an older gateway does not say. */
  readonly endsAtMs: number | undefined;
}

function readRequest(method: string, raw: unknown): TeamRequest | undefined {
  const kind = REQUEST_KINDS[method];
  const params = asRecord(raw);
  const id = params["requestId"];
  if (kind === undefined || typeof id !== "string" || id === "") return undefined;
  const end = params["expiresAtMs"];
  return { id, kind, params, endsAtMs: typeof end === "number" ? end : undefined };
}

/** Takes the request that ends first; without an end it keeps its place behind those that have one. */
function takeSoonest(waiting: TeamRequest[]): TeamRequest | undefined {
  const end = (r: TeamRequest): number => r.endsAtMs ?? Number.MAX_SAFE_INTEGER;
  waiting.sort((a, b) => end(a) - end(b));
  return waiting.shift();
}

/** What the gateway still waits for; `undefined` from one that cannot say (an older one, or an error). */
async function waitingAtGateway(
  client: TeamRpcClient,
): Promise<Array<Record<string, unknown>> | undefined> {
  try {
    const { requests } = asRecord(await client.call("hitl.pendingQueue", {}));
    return Array.isArray(requests) ? requests.map(asRecord) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the gateway has ended this request. One that cannot say counts as still waiting. */
async function hasEnded(client: TeamRpcClient, id: string): Promise<boolean> {
  const now = await waitingAtGateway(client);
  return now !== undefined && !now.some((r) => asRecord(r["params"])["requestId"] === id);
}

/** Without federation no colleague can ask anything, and nobody would see why nothing comes. */
async function federationIsOff(client: TeamRpcClient): Promise<boolean> {
  try {
    await client.call("federation.peers", {});
    return false;
  } catch (e) {
    return isNamespaceNotFound(e, "federation");
  }
}

const messageOf = (e: unknown): string =>
  stripTerminalText(e instanceof Error ? e.message : String(e));

/** Asks until the connection is lost; then says so and sets exit code 1. */
export async function listenForRequests(
  client: ListenClient,
  screen: ListenScreen = TERMINAL,
): Promise<void> {
  const waiting: TeamRequest[] = [];
  const seen = new Set<string>();
  const lost = new AbortController();
  let turn: Promise<void> = Promise.resolve();

  const add = (method: string, params: unknown): void => {
    const request = readRequest(method, params);
    if (request === undefined || seen.has(request.id)) return;
    seen.add(request.id);
    waiting.push(request);
    // One turn for each request; it takes the one that ends first among those that wait by then.
    turn = turn
      .then(() => askNext(client, waiting, screen, lost.signal))
      .catch((e: unknown) => screen.err(`The question could not be asked: ${messageOf(e)}\n`));
  };

  const over = new Promise<void>((resolve) => {
    client.onClose(() => {
      lost.abort();
      resolve();
    });
  });
  for (const method of Object.keys(REQUEST_KINDS)) {
    client.onNotification(method, (params) => add(method, params));
  }
  screen.out(
    "Listening for requests from your colleagues. To stop, press Ctrl+C while no question is shown.\n",
  );
  if (await federationIsOff(client)) {
    screen.out(
      "Team federation is not enabled on this gateway, so only questions from the chat bot can come. To hear from colleagues, set enabled = true under [federation] in nimbus.toml, then restart the gateway (nimbus stop, nimbus start).\n",
    );
  }
  for (const { method, params } of (await waitingAtGateway(client)) ?? []) {
    add(String(method), params);
  }

  await over;
  await turn;
  screen.err(
    "The connection to the gateway is lost, so no request can reach you here. Start the gateway, then run nimbus team listen again.\n",
  );
  process.exitCode = 1;
}

async function askNext(
  client: TeamRpcClient,
  waiting: TeamRequest[],
  screen: ListenScreen,
  lost: AbortSignal,
): Promise<void> {
  const request = takeSoonest(waiting);
  if (request === undefined || lost.aborted) return;
  const { id, kind, params } = request;
  const ended = await hasEnded(client, id);
  if (lost.aborted) return;
  if (ended) {
    screen.out(`A request from ${askerOf(params)} is no longer waiting (${WHY_NOT_WAITING}).\n`);
    return;
  }
  screen.out(`\n${kind.lines(params).join("\n")}\n`);
  const answer = await answerOnScreen(client, request, screen, lost);
  if (typeof answer === "boolean") await send(client, request, answer, screen);
  else if (!lost.aborted) screen.out(answer);
}

/** The person's yes or no, or what to say when there is none. */
async function answerOnScreen(
  client: TeamRpcClient,
  request: TeamRequest,
  screen: ListenScreen,
  lost: AbortSignal,
): Promise<boolean | string> {
  const { endsAtMs } = request;
  const end = endOfRequest(client, request, screen, lost);
  try {
    const shownAtMs = screen.nowMs();
    const until = endsAtMs === undefined ? "" : `Waiting until ${localClock(endsAtMs)}. `;
    const opts = { message: `${until}Allow it?`, initialValue: false, signal: end.signal };
    const answer = await screen.confirm(opts);
    if (end.signal.aborted) return String(end.signal.reason);
    if (screen.isCancel(answer)) return leftOpen(request);
    if (screen.nowMs() - shownAtMs >= TOO_QUICK_MS) return answer === true;
  } finally {
    end.stopWatching();
  }
  screen.out("That came too quickly to be an answer to this question.\n");
  return answerOnScreen(client, request, screen, lost);
}

/** Fires when an answer can no longer count, with what to tell the person as the reason. */
function endOfRequest(
  client: TeamRpcClient,
  { id, endsAtMs }: TeamRequest,
  screen: ListenScreen,
  lost: AbortSignal,
): { signal: AbortSignal; stopWatching: () => void } {
  const end = new AbortController();
  const onLost = (): void => end.abort("");
  lost.addEventListener("abort", onLost);
  const onTime = (): void => end.abort("Its time is over, so nothing was sent.\n");
  const timer = endsAtMs === undefined ? undefined : setTimeout(onTime, endsAtMs - screen.nowMs());
  let looking = false;
  const look = async (): Promise<void> => {
    if (looking) return;
    looking = true;
    if (await hasEnded(client, id)) {
      end.abort(`This request is no longer waiting (${WHY_NOT_WAITING}).\n`);
    }
    looking = false;
  };
  const watch = setInterval(() => void look(), screen.lookAgainMs);
  return {
    signal: end.signal,
    stopWatching: () => {
      clearTimeout(timer);
      clearInterval(watch);
      lost.removeEventListener("abort", onLost);
    },
  };
}

function leftOpen({ id, kind, endsAtMs }: TeamRequest): string {
  const until = endsAtMs === undefined ? "" : ` until ${localClock(endsAtMs)}`;
  const byId = kind.command === undefined ? "" : `, or ${kind.command(stripTerminalText(id))}`;
  return `Left open${until}. To answer it, run nimbus team listen again${byId}\n`;
}

async function send(
  client: TeamRpcClient,
  { id, kind }: TeamRequest,
  approved: boolean,
  screen: ListenScreen,
): Promise<void> {
  try {
    const reply = asRecord(
      await client.call(kind.respond, { ...kind.more, requestId: id, approved }),
    );
    if (reply["matched"] !== false) return;
    screen.out(`That request was no longer waiting (${WHY_NOT_WAITING}).\n`);
  } catch (e) {
    screen.err(`Your answer did not reach the gateway: ${messageOf(e)}\n`);
  }
}
