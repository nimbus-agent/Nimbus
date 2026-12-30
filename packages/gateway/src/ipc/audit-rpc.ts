import {
  DOORS,
  type Door,
  listByDoor,
  type ProposerProof,
  proveByProposer,
} from "../audit/agent-door-proof.ts";
import { auditExportPage, countAuditRows } from "../audit/audit-export.ts";
import {
  CONSENT_HISTORY_PAGE_MAX,
  type ConsentDecisionStatus,
  type ConsentHistoryPage,
  type ConsentHistoryQuery,
  readConsentHistory,
} from "../audit/consent-history.ts";
import { chainVerifiers, replayIncident } from "../audit/incident-replay.ts";
import { verifyAuditChain } from "../db/audit-verify.ts";
import { readToolCallLog, type ToolCallLogFilter } from "../db/tool-call-log.ts";
import { verifyEgressChain } from "../egress/egress-verify.ts";
import { IncidentError } from "../incident/assemble.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { isRecord } from "../util/json-object.ts";
import { dispatchByMethod, type RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import { isOwnerReadKind } from "./_lib/owner-kinds.ts";
import type { ClientKind } from "./server/client-kind.ts";

export type AuditRpcContext = {
  index: LocalIndex | undefined;
  /**
   * The asking connection's DECLARED kind, from the server (never a param). Every gated read checks
   * it first: the three proof reads (`requireProofCaller`) and the payload and consent reads
   * (`requireAuditOwnerReader`); absent, all of them refuse. `audit.verify` and `audit.getSummary`
   * do not read it.
   */
  callerKind?: ClientKind;
};

export class AuditRpcError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "AuditRpcError";
    this.rpcCode = rpcCode;
  }
}

function ensureIndex(ctx: AuditRpcContext): LocalIndex {
  if (ctx.index === undefined) {
    throw new AuditRpcError(-32603, "audit RPC unavailable: LocalIndex not configured");
  }
  return ctx.index;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function parseSessionId(p: Record<string, unknown>, filter: ToolCallLogFilter): void {
  if (!("sessionId" in p)) return;
  const v = p["sessionId"];
  if (typeof v !== "string") {
    throw new AuditRpcError(-32602, "audit.toolCalls: sessionId must be a string");
  }
  filter.sessionId = v;
}

function parseToolId(p: Record<string, unknown>, filter: ToolCallLogFilter): void {
  if (!("toolId" in p)) return;
  const v = p["toolId"];
  if (typeof v !== "string" || v.length === 0) {
    throw new AuditRpcError(-32602, "audit.toolCalls: toolId must be a non-empty string");
  }
  filter.toolId = v;
}

function parseStatus(p: Record<string, unknown>, filter: ToolCallLogFilter): void {
  if (!("status" in p)) return;
  const v = p["status"];
  if (v !== "ok" && v !== "error") {
    throw new AuditRpcError(-32602, "audit.toolCalls: status must be 'ok' or 'error'");
  }
  filter.status = v;
}

function parseLimit(p: Record<string, unknown>, filter: ToolCallLogFilter): void {
  if (!("limit" in p)) return;
  const v = p["limit"];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 1_000) {
    throw new AuditRpcError(-32602, "audit.toolCalls: limit must be an integer in [1, 1000]");
  }
  filter.limit = v;
}

function parseTimeBounds(p: Record<string, unknown>, filter: ToolCallLogFilter): void {
  if ("since" in p) {
    const v = p["since"];
    if (!isNonNegativeInteger(v)) {
      throw new AuditRpcError(-32602, "audit.toolCalls: since must be a non-negative integer");
    }
    filter.since = v;
  }
  if ("until" in p) {
    const v = p["until"];
    if (!isNonNegativeInteger(v)) {
      throw new AuditRpcError(-32602, "audit.toolCalls: until must be a non-negative integer");
    }
    filter.until = v;
  }
  if (filter.since !== undefined && filter.until !== undefined && filter.until < filter.since) {
    throw new AuditRpcError(-32602, "audit.toolCalls: until must be >= since");
  }
}

function parseCursor(p: Record<string, unknown>, filter: ToolCallLogFilter): void {
  if (!("cursor" in p)) return;
  const v = p["cursor"];
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    throw new AuditRpcError(
      -32602,
      "audit.toolCalls: cursor must be an object with calledAt and id",
    );
  }
  const c = v as Record<string, unknown>;
  const calledAt = c["calledAt"];
  const id = c["id"];
  if (!isNonNegativeInteger(calledAt) || !isNonNegativeInteger(id)) {
    throw new AuditRpcError(
      -32602,
      "audit.toolCalls: cursor.calledAt and cursor.id must be non-negative integers",
    );
  }
  filter.cursor = { calledAt, id };
}

function parseToolCallsParams(params: unknown): ToolCallLogFilter {
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw new AuditRpcError(-32602, "audit.toolCalls: params must be an object");
  }
  const p = params as Record<string, unknown>;
  const filter: ToolCallLogFilter = {};
  parseSessionId(p, filter);
  parseToolId(p, filter);
  parseStatus(p, filter);
  parseLimit(p, filter);
  parseTimeBounds(p, filter);
  parseCursor(p, filter);
  return filter;
}

function handleAuditVerify(
  params: unknown,
  ctx: AuditRpcContext,
): ReturnType<typeof verifyAuditChain> {
  const idx = ensureIndex(ctx);
  const full =
    params !== null &&
    typeof params === "object" &&
    (params as Record<string, unknown>)["full"] === true;
  const fromId = full ? 0 : idx.getAuditVerifiedThroughId();
  const result = verifyAuditChain(idx, { fromId });
  if (result.ok) idx.setAuditVerifiedThroughId(result.lastVerifiedId);
  return result;
}

/**
 * `audit.list`: the newest audit rows, with `actionJson`. Gated first (I63: an undeclared connection
 * is refused). For a served kind: a non-number `limit` is 100, a number is
 * floored and clamped to 1..1000, and no index answers `[]`.
 */
function handleAuditList(params: unknown, ctx: AuditRpcContext): unknown {
  requireAuditOwnerReader(ctx, "audit.list");
  let limit = 100;
  const raw =
    params !== null && typeof params === "object"
      ? (params as Record<string, unknown>)["limit"]
      : undefined;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    limit = Math.min(1000, Math.max(1, Math.floor(raw)));
  }
  if (ctx.index === undefined) return [];
  return ctx.index.listAudit(limit);
}

/** The most rows a call without `afterId` answers. */
const EXPORT_WITHOUT_PAGES_MAX = 10_000;

/**
 * `audit.export` and `audit.exportAll`: the rows with their chain, oldest first. `method` names the caller.
 * With `afterId` (0 to begin) one page and where the next one starts. Without it a bare array of the whole
 * log, or an error when the log is longer than that: never a part of it that looks like all.
 */
function handleAuditExport(method: string, params: unknown, ctx: AuditRpcContext): unknown {
  requireAuditOwnerReader(ctx, method);
  const idx = ensureIndex(ctx);
  const afterId = isRecord(params) ? params["afterId"] : undefined;
  if (afterId === undefined) {
    const rows = countAuditRows(idx.rawDb);
    if (rows > EXPORT_WITHOUT_PAGES_MAX) {
      throw new AuditRpcError(
        -32602,
        `${method}: the log has ${String(rows)} rows, too many for one reply; ask for pages with afterId, 0 to begin`,
      );
    }
    return idx.listAuditWithChain(EXPORT_WITHOUT_PAGES_MAX);
  }
  if (!isNonNegativeInteger(afterId)) {
    throw new AuditRpcError(-32602, `${method}: afterId must be a non-negative integer`);
  }
  return auditExportPage(idx, afterId);
}

function handleAuditGetSummary(_p: unknown, ctx: AuditRpcContext): unknown {
  return ensureIndex(ctx).getAuditSummary();
}

function handleAuditToolCalls(params: unknown, ctx: AuditRpcContext): unknown {
  requireAuditOwnerReader(ctx, "audit.toolCalls");
  const filter = parseToolCallsParams(params);
  const idx = ensureIndex(ctx);
  return readToolCallLog(idx.getDatabase(), filter);
}

// ---- Phase 28 AD4: the proof of an outside agent's actions --------------------------------------

const PROPOSER_MAX = 400;

/** Step 1 of the proof methods and the replay, BEFORE the params and any read: an owner READ kind (I63). */
function requireProofCaller(ctx: AuditRpcContext, method: string): void {
  if (ctx.callerKind === undefined || !isOwnerReadKind(ctx.callerKind)) {
    throw new AuditRpcError(-32001, `${method} needs a connection that declared cli, ui or editor`);
  }
}

function paramsObject(params: unknown, method: string): Record<string, unknown> {
  if (params === undefined) return {};
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw new AuditRpcError(-32602, `${method}: params must be an object`);
  }
  return params as Record<string, unknown>;
}

function optionalMs(p: Record<string, unknown>, key: string, method: string): number | undefined {
  if (!(key in p) || p[key] === undefined) return undefined;
  const v = p[key];
  if (!isNonNegativeInteger(v)) {
    throw new AuditRpcError(-32602, `${method}: ${key} must be a non-negative integer`);
  }
  return v;
}

function optionalProposer(p: Record<string, unknown>, method: string): string | undefined {
  if (!("proposer" in p) || p["proposer"] === undefined) return undefined;
  const v = p["proposer"];
  if (typeof v !== "string" || v.length === 0 || v.length > PROPOSER_MAX) {
    throw new AuditRpcError(
      -32602,
      `${method}: proposer must be a string of 1 to ${String(PROPOSER_MAX)} characters`,
    );
  }
  return v;
}

function windowOf(p: Record<string, unknown>, method: string) {
  const sinceMs = optionalMs(p, "sinceMs", method);
  const untilMs = optionalMs(p, "untilMs", method);
  if (sinceMs !== undefined && untilMs !== undefined && untilMs < sinceMs) {
    throw new AuditRpcError(-32602, `${method}: untilMs must be >= sinceMs`);
  }
  return { sinceMs, untilMs };
}

/** `nimbus prove --by-proposer`: the agent door's actions by the client's own label, with both chains verified. */
function handleProveByProposer(params: unknown, ctx: AuditRpcContext): ProposerProof {
  const method = "audit.proveByProposer";
  requireProofCaller(ctx, method);
  const p = paramsObject(params, method);
  const { sinceMs, untilMs } = windowOf(p, method);
  const proposer = optionalProposer(p, method);
  const idx = ensureIndex(ctx);
  const audit = verifyAuditChain(idx, { fromId: 0 });
  const egress = verifyEgressChain(idx.rawDb);
  return proveByProposer(idx.rawDb, {
    sinceMs,
    untilMs,
    byLabel: proposer,
    // With a real break the gaps are not what makes the log untrustworthy.
    audit: {
      ok: audit.ok,
      reason: audit.reason,
      gaps: audit.firstBreakAtId === undefined ? audit.gaps : undefined,
    },
    egress: { ok: egress.ok, reason: egress.reason },
  });
}

/** `nimbus audit --door`: the newest audit rows that came through one door. */
function handleListByDoor(params: unknown, ctx: AuditRpcContext): unknown {
  const method = "audit.listByDoor";
  requireProofCaller(ctx, method);
  const p = paramsObject(params, method);
  const door = p["door"];
  if (typeof door !== "string" || !(DOORS as readonly string[]).includes(door)) {
    throw new AuditRpcError(-32602, `${method}: door must be one of ${DOORS.join(", ")}`);
  }
  const { sinceMs, untilMs } = windowOf(p, method);
  const proposer = optionalProposer(p, method);
  if (proposer !== undefined && door !== "agent") {
    throw new AuditRpcError(-32602, `${method}: proposer applies to the agent door only`);
  }
  let limit: number | undefined;
  if ("limit" in p && p["limit"] !== undefined) {
    const v = p["limit"];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 1_000) {
      throw new AuditRpcError(-32602, `${method}: limit must be an integer in [1, 1000]`);
    }
    limit = v;
  }
  const idx = ensureIndex(ctx);
  return listByDoor(idx.rawDb, { door: door as Door, byLabel: proposer, sinceMs, untilMs, limit });
}

/**
 * `nimbus audit replay <incident-id>` (Phase 10 IC4): the record's versions, the Nimbus actions linked to it with
 * the prompt text shown to the owner, and both chains verified over the range read. The kind is the CONNECTION's
 * (`requireProofCaller`, first, before the params and any read); it is never renderer-callable (I7) and the
 * whole `audit` namespace is LAN-forbidden (I5). An unknown id answers `ERR_INCIDENT_NOT_FOUND`.
 */
function handleReplay(params: unknown, ctx: AuditRpcContext): unknown {
  const method = "audit.replay";
  requireProofCaller(ctx, method);
  const p = paramsObject(params, method);
  for (const key of Object.keys(p)) {
    if (key !== "id" && key !== "full") {
      throw new AuditRpcError(-32602, `${method}: unknown parameter "${key}"`);
    }
  }
  const id = p["id"];
  if (typeof id !== "string" || id.trim() === "" || id.length > 256) {
    throw new AuditRpcError(-32602, `${method}: id must be a non-empty string`);
  }
  if (p["full"] !== undefined && typeof p["full"] !== "boolean") {
    throw new AuditRpcError(-32602, `${method}: full must be a boolean`);
  }
  const idx = ensureIndex(ctx);
  try {
    return replayIncident(idx.rawDb, id.trim(), chainVerifiers(idx), {
      includeRecords: p["full"] === true,
    });
  } catch (e) {
    if (e instanceof IncidentError) throw new AuditRpcError(-32602, `${e.code}: ${e.message}`);
    throw e;
  }
}

// ---- Phase 8.5: the owner's consent history (I63) -----------------------------------------------

/**
 * Step 1 of an `audit.*` read that returns payload content or the owner's decisions, BEFORE the params and any
 * read (I63). Served: a connection that declared an owner read kind (`cli`, `ui`, `editor`). Every other kind,
 * an undeclared (`unknown`) connection and an absent kind are refused with `-32000 ERR_AUDIT_FORBIDDEN_CLIENT`.
 * The kind is the connection's declaration, not proof.
 */
export function requireAuditOwnerReader(ctx: AuditRpcContext, method: string): void {
  const kind = ctx.callerKind;
  if (kind === undefined || !isOwnerReadKind(kind)) throw auditForbiddenClient(method);
}

function auditForbiddenClient(method: string): AuditRpcError {
  return new AuditRpcError(
    -32000,
    `ERR_AUDIT_FORBIDDEN_CLIENT: ${method} is served only to the owner's own surfaces (the CLI, the desktop and the editor), on a connection that declared its kind`,
  );
}

const CONSENT_HISTORY_KEYS: ReadonlySet<string> = new Set([
  "cursor",
  "limit",
  "sinceMs",
  "untilMs",
  "decision",
]);
const CONSENT_DECISIONS: readonly ConsentDecisionStatus[] = [
  "approved",
  "rejected",
  "standing_approved",
];

function consentHistoryKeys(p: Record<string, unknown>, method: string): void {
  for (const key of Object.keys(p)) {
    if (!CONSENT_HISTORY_KEYS.has(key)) {
      throw new AuditRpcError(-32602, `${method}: unknown parameter "${key}"`);
    }
  }
}

function consentHistoryCursor(p: Record<string, unknown>, method: string): number | undefined {
  if (!("cursor" in p) || p["cursor"] === undefined) return undefined;
  const v = p["cursor"];
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    throw new AuditRpcError(-32602, `${method}: cursor must be an object { id }`);
  }
  const c = v as Record<string, unknown>;
  const keys = Object.keys(c);
  const id = c["id"];
  if (keys.length !== 1 || keys[0] !== "id" || !isNonNegativeInteger(id) || id < 1) {
    throw new AuditRpcError(-32602, `${method}: cursor must be { id } with id a positive integer`);
  }
  return id;
}

function consentHistoryLimit(p: Record<string, unknown>, method: string): number {
  if (!("limit" in p) || p["limit"] === undefined) return CONSENT_HISTORY_PAGE_MAX;
  const v = p["limit"];
  if (!isNonNegativeInteger(v) || v < 1 || v > CONSENT_HISTORY_PAGE_MAX) {
    throw new AuditRpcError(
      -32602,
      `${method}: limit must be an integer in [1, ${String(CONSENT_HISTORY_PAGE_MAX)}]`,
    );
  }
  return v;
}

function consentHistoryDecision(
  p: Record<string, unknown>,
  method: string,
): ConsentDecisionStatus | undefined {
  if (!("decision" in p) || p["decision"] === undefined) return undefined;
  const v = p["decision"];
  const decision = CONSENT_DECISIONS.find((d) => d === v);
  if (decision === undefined) {
    throw new AuditRpcError(
      -32602,
      `${method}: decision must be one of ${CONSENT_DECISIONS.join(", ")}`,
    );
  }
  return decision;
}

/**
 * `audit.consentHistory`: the owner's recorded consent decisions, newest first, metadata only (no `action_json`).
 * The kind is checked first, before the params and any read; undeclared connections are refused (I63).
 */
function handleConsentHistory(params: unknown, ctx: AuditRpcContext): ConsentHistoryPage {
  requireAuditOwnerReader(ctx, "audit.consentHistory");
  const method = "audit.consentHistory";
  const p = paramsObject(params, method);
  consentHistoryKeys(p, method);
  const beforeId = consentHistoryCursor(p, method);
  const limit = consentHistoryLimit(p, method);
  const { sinceMs, untilMs } = windowOf(p, method);
  const decision = consentHistoryDecision(p, method);
  const query: ConsentHistoryQuery = {
    limit,
    ...(beforeId === undefined ? {} : { beforeId }),
    ...(sinceMs === undefined ? {} : { sinceMs }),
    ...(untilMs === undefined ? {} : { untilMs }),
    ...(decision === undefined ? {} : { decision }),
  };
  const idx = ensureIndex(ctx);
  return readConsentHistory(idx.rawDb, query);
}

export async function dispatchAuditRpc(
  method: string,
  params: unknown,
  ctx: AuditRpcContext,
): Promise<RpcMissOrHit> {
  return dispatchByMethod<AuditRpcContext>(method, params, ctx, {
    "audit.verify": handleAuditVerify,
    "audit.list": handleAuditList,
    "audit.exportAll": (p, c) => handleAuditExport("audit.exportAll", p, c),
    "audit.export": (p, c) => handleAuditExport("audit.export", p, c),
    "audit.getSummary": handleAuditGetSummary,
    "audit.toolCalls": handleAuditToolCalls,
    "audit.proveByProposer": handleProveByProposer,
    "audit.listByDoor": handleListByDoor,
    "audit.replay": handleReplay,
    "audit.consentHistory": handleConsentHistory,
  });
}
