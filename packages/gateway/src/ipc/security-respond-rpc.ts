/**
 * `security.respond` (Phase 12 Wave 3), the owner's one door to the four security incident writes, which no model,
 * agent, workflow step or standing rule can reach:
 *
 *   security.respond { change, target, login? }
 *     -> { outcome: "executed" | "rejected" | "refused", target, actionType, reason?, status?, note? }
 *
 * It is `security.triage`'s twin: served to `cli` and `ui` only (I63), never over LAN (I5), from the desktop's page
 * (I7), HTTP (I13) or MCP, refused on a demo gateway (I41), and run by the same executor, so the state is read and
 * shown first and only a person's answer on this connection approves.
 */
import { connectorWriteRowByActionType } from "../connectors/connector-write-registry.ts";
import { beforeReplyJson, stringAt } from "../connectors/connector-writes/before-select.ts";
import { mcpClientToolKey } from "../connectors/lazy-mesh/tool-map.ts";
import { serviceOf } from "../engine/service-of.ts";
import type { PlannedAction } from "../engine/types.ts";
import { isOwnerWriteKind } from "./_lib/owner-kinds.ts";
import {
  cleanErrorText,
  type MakeOwnerWriteExecutor,
  type OwnerWriteRun,
  reportedError,
  runOwnerWrite,
} from "./_lib/owner-write.ts";
import type { ClientKind } from "./server/client-kind.ts";

export const SECURITY_RESPOND_METHOD = "security.respond";

export class SecurityRespondRpcError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "SecurityRespondRpcError";
    this.rpcCode = rpcCode;
  }
}

export interface SecurityRespondRpcCtx {
  readonly makeExecutor: MakeOwnerWriteExecutor;
  /** False until `gateway-main.ts` binds the executor, and always on a demo gateway. */
  readonly ready: () => boolean;
}

export type SecurityRespondCaller = { readonly kind: ClientKind; readonly clientId?: string };

export interface SecurityRespondReply {
  readonly outcome: "executed" | "rejected" | "refused";
  readonly target: string;
  readonly actionType: string;
  readonly reason?: string;
  /** The change was sent, and no read afterwards showed it. */
  readonly status?: "unconfirmed";
  /** What the connector says the change does not do. */
  readonly note?: string;
}

const ACTIONS = {
  suspend: "okta.user.suspend",
  unsuspend: "okta.user.unsuspend",
  resolve: "firehydrant.incident.resolve",
  close: "firehydrant.incident.close",
} as const;
type Change = keyof typeof ACTIONS;

/** The connectors' own rules for an id, checked before anything is asked. */
const OKTA_USER_ID = /^00u[A-Za-z0-9]{17}$/;
const FIREHYDRANT_ID = /^[A-Za-z0-9-]{1,64}$/;
const FIREHYDRANT_PREFIX = "firehydrant:";
const LOGIN_MAX = 180;
const PARAM_KEYS: ReadonlySet<string> = new Set(["change", "target", "login"]);

const NON_HUMAN_REASON =
  "only a person can approve this change, and this answer did not come from one; nothing was sent";

function bad(message: string): SecurityRespondRpcError {
  return new SecurityRespondRpcError(-32602, `security.respond: ${message}`);
}

const isChange = (v: unknown): v is Change => typeof v === "string" && Object.hasOwn(ACTIONS, v);

interface Request {
  readonly actionType: string;
  readonly target: string;
  readonly input: Readonly<Record<string, string>>;
}

function oktaRequest(actionType: string, target: string, login: unknown): Request {
  if (!OKTA_USER_ID.test(target)) {
    throw bad("target must be an Okta user id: 00u and 17 more letters or digits");
  }
  if (typeof login !== "string" || login === "" || login.length > LOGIN_MAX) {
    throw bad(`login is required for an Okta user, 1 to ${String(LOGIN_MAX)} characters`);
  }
  return { actionType, target, input: { userId: target, login } };
}

function firehydrantRequest(actionType: string, target: string, login: unknown): Request {
  if (login !== undefined) throw bad("login is only for an Okta user");
  const incidentId = target.startsWith(FIREHYDRANT_PREFIX)
    ? target.slice(FIREHYDRANT_PREFIX.length)
    : target;
  if (!FIREHYDRANT_ID.test(incidentId)) {
    throw bad("target must be a FireHydrant incident id: letters, digits and hyphens");
  }
  return { actionType, target: incidentId, input: { incidentId } };
}

function parseRequest(params: unknown): Request {
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw bad("params must be an object");
  }
  const rec = params as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!PARAM_KEYS.has(key)) throw bad(`unknown param ${JSON.stringify(key)}`);
  }
  const { change, target, login } = rec;
  if (!isChange(change)) throw bad(`change must be one of: ${Object.keys(ACTIONS).join(", ")}`);
  if (typeof target !== "string") throw bad("target must be a string");
  const actionType = ACTIONS[change];
  return serviceOf(actionType) === "okta"
    ? oktaRequest(actionType, target, login)
    : firehydrantRequest(actionType, target, login);
}

function failed(message: string): SecurityRespondRpcError {
  return new SecurityRespondRpcError(
    -32000,
    `ERR_SECURITY_RESPOND_FAILED: ${cleanErrorText(message)}`,
  );
}

/** The write was sent. Anything but the connector's own `confirmed: true` is a change nobody saw. */
function afterWrite(result: unknown): Pick<SecurityRespondReply, "status" | "note"> {
  let reply: unknown;
  try {
    reply = beforeReplyJson(result);
  } catch {
    return { status: "unconfirmed" };
  }
  const confirmed =
    typeof reply === "object" && reply !== null && "confirmed" in reply && reply.confirmed === true;
  const note = stringAt(reply, ["note"]);
  return {
    ...(confirmed ? {} : { status: "unconfirmed" as const }),
    ...(note === undefined ? {} : { note: cleanErrorText(note) }),
  };
}

async function run(
  ctx: SecurityRespondRpcCtx,
  clientId: string,
  action: PlannedAction,
): Promise<OwnerWriteRun> {
  try {
    return await runOwnerWrite(ctx.makeExecutor, clientId, action);
  } catch (err) {
    throw failed(err instanceof Error ? err.message : String(err));
  }
}

async function respond(
  p: Request,
  ctx: SecurityRespondRpcCtx,
  clientId: string,
): Promise<SecurityRespondReply> {
  const row = connectorWriteRowByActionType(p.actionType);
  const { result, nonHuman, asked } = await run(ctx, clientId, {
    type: row.actionType,
    payload: {
      mcpToolId: mcpClientToolKey(serviceOf(row.actionType), row.toolId),
      input: p.input,
    },
  });
  const about = { target: p.target, actionType: p.actionType };
  if (result.status === "rejected") {
    return {
      // No prompt was shown: a check before it refused the write.
      outcome: asked || nonHuman ? "rejected" : "refused",
      ...about,
      reason: nonHuman ? NON_HUMAN_REASON : result.reason,
    };
  }
  const vendorError = reportedError(result.result);
  if (vendorError !== undefined) throw failed(vendorError);
  return { outcome: "executed", ...about, ...afterWrite(result.result) };
}

export async function securityRespond(
  params: unknown,
  ctx: SecurityRespondRpcCtx,
  caller: SecurityRespondCaller,
): Promise<SecurityRespondReply> {
  if (!isOwnerWriteKind(caller.kind)) {
    throw new SecurityRespondRpcError(
      -32000,
      "ERR_SECURITY_FORBIDDEN_CLIENT: security.respond is served only to a connection that declared cli or ui (today, nimbus security respond)",
    );
  }
  const p = parseRequest(params);
  if (caller.clientId === undefined || caller.clientId === "") {
    throw bad("no connection to ask the owner on");
  }
  if (!ctx.ready()) {
    throw new SecurityRespondRpcError(
      -32000,
      "ERR_SECURITY_RESPOND_UNAVAILABLE: this gateway has no executor for it (a demo gateway never has one)",
    );
  }
  return respond(p, ctx, caller.clientId);
}
