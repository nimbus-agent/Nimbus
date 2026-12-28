import { envGet } from "../env.ts";
import { AgentBriefRouter, type BriefNotificationSource } from "./agent-brief-router.ts";

/**
 * Default wall-clock a CLI caller waits for an agent brief.
 *
 * This is a CLIENT-side cap and it silently bounds the gateway's own
 * `[agents] synthesis_timeout_ms`: whichever is smaller wins, and the caller
 * only ever sees the client's error. At the previous 30_000 a gateway
 * configured for 90_000 could never deliver, so any local model slow enough to
 * need more than 30s was unusable for briefs through the CLI — a 14B-class
 * model renders `catchup` in ~41s. Raised so the local-first default path works
 * out of the box; lower it via NIMBUS_BRIEF_TIMEOUT_MS if you would rather fail
 * fast than wait.
 */
const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Resolve the brief timeout, honouring NIMBUS_BRIEF_TIMEOUT_MS.
 *
 * Read per call, never cached: tests and callers set the variable after this
 * module is imported. A non-positive or unparseable value falls back to the
 * default rather than throwing — a malformed override should not make every
 * brief unrunnable.
 */
export function resolveBriefTimeoutMs(): number {
  const raw = envGet("NIMBUS_BRIEF_TIMEOUT_MS");
  if (raw === undefined || raw === "") return DEFAULT_TIMEOUT_MS;
  // Number(), not parseInt(): parseInt stops at the first non-digit, so "40ms"
  // becomes 40 and "1.5" becomes 1 — a 1ms timeout that fails every brief
  // instantly, which is strictly worse than ignoring the override.
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return n;
}

/**
 * What a brief round trip needs of a connection. `onClose`/`offClose` are optional because an MCP
 * transport may lack them; without them a lost gateway is only noticed by the timeout.
 */
export interface AgentBriefClient extends BriefNotificationSource {
  call<R>(method: string, params?: unknown): Promise<R>;
  onClose?(handler: (err: Error) => void): void;
  offClose?(handler: (err: Error) => void): void;
}

/** A brief as the gateway delivered it: the rendered Markdown plus the structured findings. */
export type AgentBriefResult<T> = { brief: string; findings: T };

export interface AgentBriefRequest<T> {
  /** Names the `agents.<agentName>` call and the `<agentName>.briefReady` / `.briefError` answer. */
  readonly agentName: string;
  readonly callParams: Record<string, unknown>;
  /** Checks the brief's findings; `undefined` passes them on unread. */
  readonly guard: ((x: unknown) => x is T) | undefined;
  /** How long to wait for the brief. Default: {@link resolveBriefTimeoutMs}. */
  readonly timeoutMs?: number | undefined;
}

/** One router per client, so listeners are registered once per agent name per connection. */
const routers = new WeakMap<object, AgentBriefRouter>();

function routerFor(client: BriefNotificationSource): AgentBriefRouter {
  // No cast: an interface with a method member is assignable to `object`.
  const existing = routers.get(client);
  if (existing !== undefined) return existing;
  const created = new AgentBriefRouter(client);
  routers.set(client, created);
  return created;
}

/**
 * Ask an agent for a brief and wait for it: the ONE round trip behind every CLI command and MCP tool
 * that shows a brief.
 *
 * The gateway answers `agents.*` with a sessionId at once and sends the brief later, most of them to
 * EVERY connection. So the wait is bound to that sessionId: a brief another program asked for is
 * never taken for this one. A caller that listened for `<agent>.briefReady` by itself could take the
 * first to arrive, so `agent-brief-request.test.ts` refuses a new listener.
 *
 * Rejects with the gateway's own error, on a malformed brief, on the timeout, and as soon as the
 * connection closes: a brief can no longer arrive then.
 */
export async function requestAgentBrief<T>(
  client: AgentBriefClient,
  req: AgentBriefRequest<T>,
): Promise<AgentBriefResult<T>> {
  const timeoutMs = req.timeoutMs ?? resolveBriefTimeoutMs();
  // Armed BEFORE the call, so a fast agent cannot answer while nobody is listening.
  const pending = routerFor(client).expect(req.agentName, req.guard, timeoutMs);
  // Watched FROM CREATION (F30). Nothing else is attached until the `await` below, so a rejection
  // that settles while the call is still open (a `briefError` for a ref that resolves to nothing, a
  // timeout shorter than the reply, the gateway going away) was an unhandled one: Bun printed a stack
  // trace beside the clean message, and the process exited 1. The no-op catch silences the RUNTIME,
  // not the error: the `await` below still rejects with it.
  pending.result.catch(() => {});
  const onClose = (err: Error): void => pending.fail(err);
  client.onClose?.(onClose);
  try {
    const reply = await client.call<{ sessionId?: unknown } | null>(
      `agents.${req.agentName}`,
      req.callParams,
    );
    const sessionId = reply?.sessionId;
    // No brief could ever be matched to it: say so now, not after the whole timeout.
    if (typeof sessionId !== "string") throw new Error(`Malformed agents.${req.agentName} reply`);
    pending.bindSession(sessionId);
    return await pending.result;
  } finally {
    client.offClose?.(onClose);
    // Also after a refused call: a waiter left armed keeps its timer, and with it the process, alive.
    pending.cancel();
  }
}

/**
 * Reject every brief in flight on this client. For the MCP adapter's reconnect `invalidate` hook and
 * its `onClose` bridge, which learn of a dead transport from calls that are not brief calls.
 */
export function failBriefsForClient(client: object, err: Error): void {
  routers.get(client)?.failAll(err);
}
