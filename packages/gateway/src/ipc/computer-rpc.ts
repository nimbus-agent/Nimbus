import type { Database } from "bun:sqlite";
import { isAbsolute } from "node:path";
import type {
  CuActionConsentBroker,
  CuEnvelopeConsentBroker,
} from "../computer-use/cu-consent-broker.ts";
import {
  type CuGateDeps,
  closeSession,
  isCuActionKind,
  type OpenSessionRequest,
  openSession,
  type RunActionRequest,
  runAction,
} from "../computer-use/cu-gate.ts";
import { asRecord } from "../connectors/unknown-record.ts";
import {
  dispatchByMethod,
  type RpcMethodHandlerMap,
  type RpcMissOrHit,
} from "./_lib/dispatch-by-method.ts";
import { COMPUTER_RPC_BY_KIND } from "./_lib/owner-kinds.ts";
import { requireNonEmptyStringParam, stringArrayAllOrNothing } from "./rpc-params.ts";
import type { ClientKind } from "./server/client-kind.ts";

/** A `ComputerRpcError` carries the JSON-RPC error code surfaced by the dispatcher chain. */
export class ComputerRpcError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
    this.name = "ComputerRpcError";
  }
}

export interface ComputerRpcCtx {
  /**
   * Everything `openSession`/`runAction`/`closeSession` need, built for ONE connection: its
   * `requestApproval` sends the envelope or action prompt to that connection only (I35, OR-MCU-2).
   */
  readonly gateDepsFor: (clientId: string) => CuGateDeps;
  /** The owner-approval brokers this surface answers into (I35). */
  readonly envelopeConsent: CuEnvelopeConsentBroker;
  readonly actionConsent: CuActionConsentBroker;
}

/** The connection a call came from, as the server knows it: its id, and the kind it declared. */
export interface ComputerCaller {
  readonly clientId: string;
  readonly kind: ClientKind;
}

/** One call's context: the calling connection and the gate deps bound to it. */
interface ComputerCallCtx {
  readonly clientId: string;
  readonly gateDeps: CuGateDeps;
  readonly envelopeConsent: CuEnvelopeConsentBroker;
  readonly actionConsent: CuActionConsentBroker;
}

/**
 * The client's declared answer source, as sent, or `undefined` (an older client that sends none).
 * Only the exact string `human` approves; the broker compares, nothing here interprets it.
 */
function answerSourceOf(params: unknown): string | undefined {
  const v = asRecord(params)?.["answerSource"];
  return typeof v === "string" ? v : undefined;
}

/** `ERR_INVALID_PARAMS: <key> (non-empty string) required`, as a `ComputerRpcError`. */
function requireString(params: unknown, key: string): string {
  return requireNonEmptyStringParam(params, key, ComputerRpcError);
}

/**
 * Two lanes ship. `screen` is a `KNOWN_CU_LANES` member with no implementation, so it is rejected
 * HERE rather than allowed through to a gate that would refuse it less clearly — and rejected at
 * the TRANSPORT, because a TS type is erased by the time an externally-supplied value reaches this
 * module as `unknown`.
 */
function requireShippedLane(params: unknown): "browser" | "terminal" {
  const v = asRecord(params)?.["lane"];
  if (v !== "browser" && v !== "terminal") {
    throw new ComputerRpcError(-32602, 'ERR_INVALID_PARAMS: lane must be "browser" or "terminal"');
  }
  return v;
}

/**
 * Absolute-only, and REFUSED rather than resolved: the gateway's working directory is not the
 * caller's, so resolving here would grant a real directory nobody named. Mirrors `exec-policy.ts`'s
 * `requireAbsolute` and the CLI's own client-side resolution.
 */
function requireAbsolutePath(params: unknown, key: string): string {
  const v = requireString(params, key);
  if (!isAbsolute(v)) {
    throw new ComputerRpcError(-32602, `ERR_INVALID_PARAMS: ${key} must be an absolute path`);
  }
  return v;
}

interface CuSessionStatusEntry {
  readonly sessionId: string;
  readonly lane: string;
  readonly openedAt: number;
  readonly closedAt: number | null;
  readonly closeReason: string | null;
  readonly taintedAt: number | null;
  readonly actionsUsed: number;
  readonly open: boolean;
}

interface CuSessionRow {
  readonly id: string;
  readonly lane: string;
  readonly opened_at: number;
  readonly closed_at: number | null;
  readonly close_reason: string | null;
  readonly tainted_at: number | null;
  readonly actions_used: number;
}

function toStatusEntry(row: CuSessionRow): CuSessionStatusEntry {
  return {
    sessionId: row.id,
    lane: row.lane,
    openedAt: row.opened_at,
    closedAt: row.closed_at,
    closeReason: row.close_reason,
    taintedAt: row.tainted_at,
    actionsUsed: row.actions_used,
    open: row.closed_at === null,
  };
}

/**
 * Reads the durable `cu_session` replay-body row(s) (V57) -- a plain read, not a mutation, so no
 * owner-consent gate applies. A specific `sessionId` returns at most one entry, an empty list if
 * it does not exist (never a throw: "not found" is a normal answer for a status probe, matching
 * `closeSession`'s own `not_found` result rather than raising an error for it). Omitting the id
 * lists the most recently opened sessions, which is what `nimbus computer sessions` needs.
 */
function querySessionStatus(
  db: Database,
  sessionId: string | undefined,
): { sessions: CuSessionStatusEntry[] } {
  if (sessionId !== undefined) {
    const row = db
      .query(
        `SELECT id, lane, opened_at, closed_at, close_reason, tainted_at, actions_used
         FROM cu_session WHERE id = ?`,
      )
      .get(sessionId) as CuSessionRow | null;
    return { sessions: row === null ? [] : [toStatusEntry(row)] };
  }
  const rows = db
    .query(
      `SELECT id, lane, opened_at, closed_at, close_reason, tainted_at, actions_used
       FROM cu_session ORDER BY opened_at DESC LIMIT 50`,
    )
    .all() as CuSessionRow[];
  return { sessions: rows.map(toStatusEntry) };
}

const HANDLERS: RpcMethodHandlerMap<ComputerCallCtx> = {
  // The I35 chokepoint's only transport. Everything crossing this boundary is `unknown` until
  // validated -- no casts on `params`.
  "computer.sessionOpen": (params, ctx) => {
    const lane = requireShippedLane(params);
    const rec = asRecord(params) ?? {};
    const bounds = {
      ...(typeof rec["maxActions"] === "number" ? { maxActions: rec["maxActions"] } : {}),
      ...(typeof rec["maxWallClockMs"] === "number"
        ? { maxWallClockMs: rec["maxWallClockMs"] }
        : {}),
    };
    const req: OpenSessionRequest =
      lane === "browser"
        ? {
            lane,
            // All or nothing: a mixed array is an EMPTY origin list, never the partial allowlist
            // its string elements would make — a set of origins nobody chose.
            navigateOrigins: stringArrayAllOrNothing(rec["navigateOrigins"]),
            scriptOrigins: stringArrayAllOrNothing(rec["scriptOrigins"]),
            ...bounds,
          }
        : {
            lane,
            // REQUIRED, never defaulted: defaulting would silently grant the gateway's own working
            // directory, which is not the caller's and is not anything the owner chose.
            cwd: requireAbsolutePath(params, "cwd"),
            ...(typeof rec["shellId"] === "string" ? { shellId: rec["shellId"] } : {}),
            ...bounds,
          };
    return openSession(req, ctx.gateDeps);
  },

  "computer.sessionClose": (params, ctx) => {
    const sessionId = requireString(params, "sessionId");
    return closeSession(sessionId, ctx.gateDeps);
  },

  "computer.act": (params, ctx) => {
    const sessionId = requireString(params, "sessionId");
    const rec = asRecord(params) ?? {};
    const kind = rec["kind"];
    // Validated with the EXPORTED runtime guard, BEFORE constructing a `RunActionRequest` and
    // before `runAction` is ever called -- an unrecognised kind must never consume a live
    // session's action budget.
    if (!isCuActionKind(kind)) {
      throw new ComputerRpcError(
        -32602,
        "ERR_INVALID_PARAMS: kind must be a recognised action kind",
      );
    }
    const req: RunActionRequest = {
      sessionId,
      kind,
      ...(typeof rec["selector"] === "string" ? { selector: rec["selector"] } : {}),
      ...(typeof rec["text"] === "string" ? { text: rec["text"] } : {}),
      ...(typeof rec["url"] === "string" ? { url: rec["url"] } : {}),
      ...(typeof rec["modelDescription"] === "string"
        ? { modelDescription: rec["modelDescription"] }
        : {}),
    };
    return runAction(req, ctx.gateDeps);
  },

  "computer.sessionStatus": (params, ctx) => {
    const raw = asRecord(params)?.["sessionId"];
    const sessionId = typeof raw === "string" && raw.length > 0 ? raw : undefined;
    return querySessionStatus(ctx.gateDeps.db, sessionId);
  },

  "computer.approvalRespond": (params, ctx) => {
    const requestId = requireString(params, "requestId");
    // Strict `=== true`: a missing or malformed field must read as denial, never approval.
    const approved = asRecord(params)?.["approved"] === true;
    // The caller does not say which broker a requestId belongs to (a session-open envelope prompt
    // and a per-action prompt share one `computer.approvalRespond` verb), so try both. Each broker
    // mints its own `randomUUID()`, so at most one of the two calls can ever match. The answer
    // matches only the connection the prompt was sent to (the server's own connection id, never a
    // parameter), and approves only when its source is `human` (I35, OR-MCU-2).
    const from = { clientId: ctx.clientId, answerSource: answerSourceOf(params) };
    const matchedEnvelope = ctx.envelopeConsent.respondFrom(requestId, approved, from);
    const matchedAction = matchedEnvelope
      ? false
      : ctx.actionConsent.respondFrom(requestId, approved, from);
    return { matched: matchedEnvelope || matchedAction };
  },
};

export function dispatchComputerRpc(
  method: string,
  params: unknown,
  ctx: ComputerRpcCtx,
  caller: ComputerCaller,
): Promise<RpcMissOrHit> {
  const { clientId, kind } = caller;
  if (Object.hasOwn(HANDLERS, method) && !COMPUTER_RPC_BY_KIND[kind]) {
    throw new ComputerRpcError(
      -32000,
      `ERR_COMPUTER_CLI_ONLY: ${method} is only for the owner's CLI, on a connection that declared its kind`,
    );
  }
  const call: ComputerCallCtx = {
    clientId,
    // Built only for a method this surface serves; an unrelated method builds nothing.
    get gateDeps() {
      return ctx.gateDepsFor(clientId);
    },
    envelopeConsent: ctx.envelopeConsent,
    actionConsent: ctx.actionConsent,
  };
  return dispatchByMethod(method, params, call, HANDLERS);
}
