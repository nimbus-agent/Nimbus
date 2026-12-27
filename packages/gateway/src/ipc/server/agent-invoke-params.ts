import { asRecord } from "../../connectors/unknown-record.ts";
import type { AgentRequestContext, AskStreamRun } from "../../engine/agent-request-context.ts";
import { GAS_LIMIT_REACHED_NOTIFICATION, type GasLimitEvent } from "../../engine/step-budget.ts";
import { MaskedChunkStream } from "../../guard/masked-chunks.ts";
import { type AtTimeError, parseAtParam } from "../../util/point-in-time-parse.ts";
import { gatewayZone } from "../../util/zoned-time.ts";
import { AUDIT_LOG_TOOL_OFFER_BY_KIND } from "../_lib/owner-kinds.ts";
import type { AgentInvokeContext } from "../agent-invoke.ts";
import type { ClientSession } from "../session.ts";
import type { ClientKind } from "./client-kind.ts";
import { RpcMethodError } from "./rpc-error.ts";

/** What `dispatchAgentInvoke` reads from the wire, parsed and validated, before any handler runs. */
export interface AgentInvokeRequest {
  readonly input: string;
  readonly stream: boolean;
  readonly sessionId: string | undefined;
  readonly agent: string | undefined;
  readonly devil: boolean;
  readonly pointInTimeMs: number | undefined;
  readonly streamId: string | undefined;
  readonly computerSessionId: string | undefined;
}

export interface AgentInvokeOffers {
  readonly offerUserMcpTools: boolean;
  readonly offerConnectorWriteTools: boolean;
  readonly offerComputerUse: boolean;
  readonly offerFileSearch: boolean;
}

/**
 * Which callers may search the owner's folders by file name (B2 step 1): `cli` only. File names are
 * private, and the found list must not be stored: `ui` and `editor` are false until each honours
 * `turnSaved`. TOTAL over `ClientKind`, so a new kind is a compile error here until decided.
 */
export const FILE_SEARCH_OFFER_BY_KIND: Readonly<Record<ClientKind, boolean>> = {
  cli: true,
  ui: false,
  editor: false,
  unknown: false,
  mcp: false,
  http: false,
  chatops: false,
  fleet: false,
  push: false,
};

export function parseOptionalString(
  rec: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const raw = rec?.[key];
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  return raw.trim();
}

export function sendAgentChunkIfStreaming(
  session: ClientSession,
  stream: boolean,
  text: string,
  streamId?: string,
): void {
  if (!stream) {
    return;
  }
  session.writeNotification({
    jsonrpc: "2.0",
    method: "agent.chunk",
    // Additive by design: without a streamId the params are byte-identical to
    // what every shipped client already parses.
    params: streamId === undefined ? { text } : { streamId, text },
  });
}

/**
 * One call's `agent.chunk` sink (I67, ruling F-1): each token as it comes to the owner's connection, held and
 * sent in masked chunks to any other. Nothing is held or sent when the call does not stream. `end()` it
 * before the call's reply.
 */
export function agentChunkStream(
  session: ClientSession,
  stream: boolean,
  streamId: string | undefined,
  isOwner: () => boolean,
): MaskedChunkStream {
  return new MaskedChunkStream(
    (text) => sendAgentChunkIfStreaming(session, stream, text, streamId),
    () => !stream || isOwner(),
  );
}

export function parseWorkflowRunParamsOverride(
  rec: Record<string, unknown> | undefined,
): Readonly<Record<string, Record<string, unknown>>> | undefined {
  const raw = rec?.["paramsOverride"];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new RpcMethodError(
      -32602,
      "workflow.run: paramsOverride must be an object keyed by step label",
    );
  }
  return raw as Readonly<Record<string, Record<string, unknown>>>;
}

/** A `trigger` or `provenance` key in the params would be a caller naming its own origin. */
export function refuseSuppliedOrigin(rec: Record<string, unknown> | undefined): void {
  if (rec === undefined) return;
  for (const key of ["trigger", "provenance"]) {
    if (Object.hasOwn(rec, key)) {
      throw new RpcMethodError(
        -32602,
        `workflow.run: ${key} is derived by the gateway and may not be sent`,
      );
    }
  }
}

/**
 * UNICAST to the acting session — never `ctx.broadcastNotification`: the event describes one
 * caller's turn, and its `streamId` is that caller's own. Sent whether or not the call streams
 * (the reply's disclosure line carries the same fact for clients that ignore notifications).
 */
function sendGasLimitReached(
  session: ClientSession,
  event: GasLimitEvent,
  streamId: string | undefined,
): void {
  session.writeNotification({
    jsonrpc: "2.0",
    method: GAS_LIMIT_REACHED_NOTIFICATION,
    params: streamId === undefined ? { ...event } : { ...event, streamId },
  });
}

function parseAgentInvokeAt(raw: unknown): number | undefined {
  try {
    return parseAtParam(raw, Date.now(), gatewayZone());
  } catch (e) {
    throw new RpcMethodError(-32602, `agent.invoke: ${(e as AtTimeError).message}`);
  }
}

/** Parse and validate `agent.invoke` params; every refusal happens here, before the handler. */
export function parseAgentInvokeParams(params: unknown): AgentInvokeRequest {
  const rec = asRecord(params);
  const pointInTimeMs = parseAgentInvokeAt(rec?.["at"]);
  const computerSessionId = parseOptionalString(rec, "computerSession");
  // `nimbus ask --computer <id>`: the session the owner opened; honoured only for a `cli` caller,
  // refused with `--at` (a point-in-time turn drives nothing).
  if (computerSessionId !== undefined && pointInTimeMs !== undefined) {
    throw new RpcMethodError(-32602, "computerSession cannot be combined with at");
  }
  return {
    input: typeof rec?.["input"] === "string" ? rec["input"] : "",
    stream: rec?.["stream"] === true,
    sessionId: parseOptionalString(rec, "sessionId"),
    agent: parseOptionalString(rec, "agent"),
    // `=== true`, matching `stream`: a truthy non-boolean from a hand-rolled client must
    // not silently switch the answer's whole posture.
    devil: rec?.["devil"] === true,
    pointInTimeMs,
    streamId: parseOptionalString(rec, "streamId"),
    computerSessionId,
  };
}

/**
 * A turn's request context, built at an IPC entry: the session, and the audit-log tool offer decided
 * from the connection's declared kind (I63, `AUDIT_LOG_TOOL_OFFER_BY_KIND`). Every IPC entry that runs a
 * model turn builds its store here, so no entry can forget the decision. `askStream` is passed by the
 * `engine.askStream` entry alone.
 */
export function requestStoreFor(
  sessionId: string | undefined,
  kind: ClientKind,
  askStream?: AskStreamRun,
): AgentRequestContext {
  const store: AgentRequestContext = {};
  if (sessionId !== undefined) store.sessionId = sessionId;
  if (AUDIT_LOG_TOOL_OFFER_BY_KIND[kind]) store.auditLogToolOffered = true;
  if (askStream !== undefined) store.askStream = askStream;
  return store;
}

export function agentInvokeRequestStore(
  req: AgentInvokeRequest,
  kind: ClientKind,
): AgentRequestContext {
  const store = requestStoreFor(req.sessionId, kind);
  if (req.pointInTimeMs !== undefined) {
    store.pointInTimeMs = req.pointInTimeMs;
  }
  return store;
}

export function buildAgentInvokePayload(
  req: AgentInvokeRequest,
  clientId: string,
  session: ClientSession,
  offers: AgentInvokeOffers,
  chunks: MaskedChunkStream,
): AgentInvokeContext {
  const payload: AgentInvokeContext = {
    clientId,
    input: req.input,
    stream: req.stream,
    sendChunk: (text: string) => {
      chunks.push(text);
    },
    ...offers,
    ...(req.computerSessionId === undefined ? {} : { computerSessionId: req.computerSessionId }),
    notifyGasLimit: (event: GasLimitEvent) => {
      sendGasLimitReached(session, event, req.streamId);
    },
  };
  if (req.sessionId !== undefined) {
    payload.sessionId = req.sessionId;
  }
  if (req.agent !== undefined) {
    payload.agent = req.agent;
  }
  if (req.devil) {
    payload.devil = true;
  }
  if (req.pointInTimeMs !== undefined) {
    payload.pointInTimeMs = req.pointInTimeMs;
  }
  return payload;
}
