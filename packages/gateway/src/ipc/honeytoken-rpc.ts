import type { GuardApprovalOutcome } from "../guard/guard-confirm.ts";
import type { HoneytokenKind } from "../honeytoken/decoy.ts";
import { HoneytokenFileError } from "../honeytoken/plant-file.ts";
import {
  type HoneytokenDetection,
  type HoneytokenService,
  HoneytokenServiceError,
  type PlantResult,
  type RemoveResult,
} from "../honeytoken/service.ts";
import type { HoneytokenAlertRow, HoneytokenRow } from "../honeytoken/store.ts";
import { isOwnerWriteKind } from "./_lib/owner-kinds.ts";
import type { ClientKind } from "./server/client-kind.ts";

/**
 * `honeytoken.*` (Phase 12 Wave 4, I69): plant, list and forget decoys, and read and end their alerts. Served only
 * to the owner's `cli` and `ui`, on a connection that completed the key-file proof (`needsProvenConnection`, checked
 * in `server.ts` before any routing). No reply holds a decoy's value.
 */

export class HoneytokenRpcError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
    this.name = "HoneytokenRpcError";
  }
}

export interface HoneytokenStatus {
  readonly detection: HoneytokenDetection;
  readonly planted: number;
  readonly openAlerts: number;
}

export interface HoneytokenRpcDeps {
  readonly service: HoneytokenService;
  /** The owner's own answer to a prompt on the calling connection. */
  readonly approve: (payload: Record<string, unknown>) => Promise<GuardApprovalOutcome>;
}

export type HoneytokenAckResult =
  | { acknowledged: true }
  | { acknowledged: false; reason: Exclude<GuardApprovalOutcome, "approved"> };

const KINDS: readonly unknown[] = ["github", "aws"];
const isKind = (v: unknown): v is HoneytokenKind => KINDS.includes(v);

function invalid(what: string): HoneytokenRpcError {
  return new HoneytokenRpcError(-32602, what);
}

function paramsOf(params: unknown, allowed: readonly string[]): Record<string, unknown> {
  const p = params ?? {};
  if (typeof p !== "object" || Array.isArray(p)) throw invalid("params must be an object");
  const stray = Object.keys(p).filter((k) => !allowed.includes(k));
  if (stray.length > 0) throw invalid(`unknown parameter: ${stray.join(", ")}`);
  return p as Record<string, unknown>;
}

async function plant(params: unknown, service: HoneytokenService): Promise<PlantResult> {
  const { file, kinds } = paramsOf(params, ["file", "kinds"]);
  if (typeof file !== "string" || file === "") throw invalid("file must be an absolute path");
  if (!Array.isArray(kinds) || kinds.length === 0 || !kinds.every(isKind)) {
    throw invalid(`kinds must list one or more of ${KINDS.join(", ")}`);
  }
  try {
    return await service.plant(file, [...new Set(kinds)]);
  } catch (e) {
    if (e instanceof HoneytokenFileError || e instanceof HoneytokenServiceError) {
      throw new HoneytokenRpcError(-32000, `ERR_HONEYTOKEN_NOT_PLANTED: ${e.message}`);
    }
    throw e;
  }
}

async function remove(params: unknown, service: HoneytokenService): Promise<RemoveResult> {
  const { id } = paramsOf(params, ["id"]);
  if (typeof id !== "string") throw invalid("id must be the id nimbus honeytoken list shows");
  const removed = await service.remove(id).catch((e: unknown) => {
    if (!(e instanceof HoneytokenServiceError)) throw e;
    throw new HoneytokenRpcError(-32000, `ERR_HONEYTOKEN_NOT_REMOVED: ${e.message}`);
  });
  if (removed === undefined) {
    throw new HoneytokenRpcError(-32000, "ERR_HONEYTOKEN_UNKNOWN: no planted decoy has that id");
  }
  return removed;
}

async function ack(params: unknown, deps: HoneytokenRpcDeps): Promise<HoneytokenAckResult> {
  const { alertId } = paramsOf(params, ["alertId"]);
  if (typeof alertId !== "number" || !Number.isSafeInteger(alertId)) {
    throw invalid("alertId must be the number nimbus honeytoken alerts shows");
  }
  const alert = deps.service.alert(alertId);
  if (alert?.ackedAt !== null) {
    throw new HoneytokenRpcError(-32000, "ERR_HONEYTOKEN_UNKNOWN: no open alert has that id");
  }
  const outcome = await deps.approve({
    alert: alert.id,
    decoy: `${alert.kind} in ${alert.file}`,
    seen: `${alert.place}: ${alert.detail}`,
    times: alert.count,
    last_seen: new Date(alert.lastSeenAt).toISOString(),
  });
  if (outcome !== "approved") return { acknowledged: false, reason: outcome };
  if (!deps.service.acknowledge(alert)) {
    throw new HoneytokenRpcError(
      -32000,
      "ERR_HONEYTOKEN_SEEN_AGAIN: it was used again while you were asked, so the alert stays; run nimbus honeytoken alerts",
    );
  }
  return { acknowledged: true };
}

export async function dispatchHoneytokenRpc(
  method: string,
  params: unknown,
  callerKind: ClientKind,
  deps: HoneytokenRpcDeps,
): Promise<
  | { kind: "miss" }
  | {
      kind: "hit";
      value:
        | PlantResult
        | RemoveResult
        | HoneytokenAckResult
        | HoneytokenStatus
        | { detection: HoneytokenDetection; honeytokens: HoneytokenRow[] }
        | { alerts: HoneytokenAlertRow[] };
    }
> {
  if (!isOwnerWriteKind(callerKind)) {
    throw new HoneytokenRpcError(
      -32000,
      `ERR_HONEYTOKEN_FORBIDDEN_CLIENT: ${method} is served only to the owner's CLI and desktop`,
    );
  }
  const { service } = deps;
  await service.recover();
  switch (method) {
    case "honeytoken.plant":
      return { kind: "hit", value: await plant(params, service) };
    case "honeytoken.remove":
      return { kind: "hit", value: await remove(params, service) };
    case "honeytoken.ack":
      return { kind: "hit", value: await ack(params, deps) };
    case "honeytoken.list":
      paramsOf(params, []);
      return {
        kind: "hit",
        value: { detection: service.detection(), honeytokens: service.list() },
      };
    case "honeytoken.status":
      paramsOf(params, []);
      return {
        kind: "hit",
        value: {
          detection: service.detection(),
          planted: service.list().length,
          openAlerts: service.openAlertCount(),
        },
      };
    case "honeytoken.alerts": {
      const { all } = paramsOf(params, ["all"]);
      if (all !== undefined && typeof all !== "boolean") throw invalid("all must be true or false");
      return { kind: "hit", value: { alerts: service.alerts(all === true) } };
    }
    default:
      return { kind: "miss" };
  }
}
