// packages/gateway/src/ipc/security-triage-rpc.ts
// Phase 12 slice 5 (T9): `security.triage`, the owner's door to the four security triage writes.
//
//   security.triage { finding, verb, reason?, resolution?, revoked?, note? }
//     -> { outcome: "executed" | "rejected" | "refused", finding, actionType, reason?, partial? }
//
// Served only to a connection that declared `cli` or `ui` (`requireSecurityOwnerKind`, I63); in the
// `security` namespace `FORBIDDEN_OVER_LAN` already refuses (I5); not in the Tauri `ALLOWED_METHODS`
// (I7), the HTTP routes (I13) or the MCP server; refused on a demo gateway (`DEMO_REFUSED_METHODS`, I41),
// where the executor is never bound anyway. Every refusal below happens before an executor is made, so
// before any vendor request. An accepted call runs through the owner's security triage executor
// (`buildSecurityTriageExecutor`, bound by `gateway-main.ts`): the before-read shows the finding's
// current state in the prompt, only a person's yes on THIS connection approves (the human-only consent wrapper `gateway-main.ts` binds), and
// no delegate or standing rule is consulted. Undoing a triage is a second, approved triage call.
import type { Database } from "bun:sqlite";
import { stripLineStructureChars } from "../agents/_lib/render.ts";
import { connectorWriteRowByActionType } from "../connectors/connector-write-registry.ts";
import { beforeReplyJson, stringAt } from "../connectors/connector-writes/before-select.ts";
import { mcpClientToolKey } from "../connectors/lazy-mesh/tool-map.ts";
import type { ToolExecutor } from "../engine/executor.ts";
import { serviceOf } from "../engine/service-of.ts";
import type { ActionResult, PlannedAction } from "../engine/types.ts";
import { resolveTriageFinding } from "../security/triage/resolve-finding.ts";
import {
  HOTSPOT_RESOLUTIONS,
  type HotspotResolution,
  isSonarCloudBase,
  needsSonarBase,
  TRIAGE_VERBS,
  type TriageFlags,
  type TriageVerb,
  triageVerbInput,
} from "../security/triage/triage-verbs.ts";
import { isOwnerWriteKind } from "./_lib/owner-kinds.ts";
import type { ClientKind } from "./server/client-kind.ts";

export const SECURITY_TRIAGE_METHOD = "security.triage";

export class SecurityTriageRpcError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "SecurityTriageRpcError";
    this.rpcCode = rpcCode;
  }
}

export interface SecurityTriageRpcCtx {
  readonly db: Database;
  /** The owner's triage executor for one call, on the asking connection; throws until bound (I41). */
  readonly makeExecutor: (opts: {
    readonly clientId: string;
    readonly onNonHuman: () => void;
    readonly onAsk: () => void;
  }) => Pick<ToolExecutor, "execute">;
  /** False until `gateway-main.ts` binds the executor, and always on a demo gateway. */
  readonly ready: () => boolean;
  /** `[security.project_repos]`, so a group key matches the brief's. */
  readonly projectRepos: () => Readonly<Record<string, string>>;
  /** The configured SonarQube base (the Vault's `sonarqube.url`), or null for the Cloud default. */
  readonly sonarqubeBase: () => Promise<string | null>;
}

export type SecurityTriageCaller = { readonly kind: ClientKind; readonly clientId?: string };

export interface SecurityTriageReply {
  readonly outcome: "executed" | "rejected" | "refused";
  /** The item id triaged (or the caller's text, when it named no finding). */
  readonly finding: string;
  /** The write's action type; null when the call named no triageable target. */
  readonly actionType: string | null;
  readonly reason?: string;
  /** GitGuardian only: the status changed but the note was not posted (`failed: <status>`). */
  readonly partial?: string;
}

/** The owner-WRITE check for the security namespace's writes: `cli` and `ui` only (I63). */
export function requireSecurityOwnerKind(kind: ClientKind): void {
  if (isOwnerWriteKind(kind)) return;
  throw new SecurityTriageRpcError(
    -32000,
    "ERR_SECURITY_FORBIDDEN_CLIENT: security.triage is served only to a connection that declared cli or ui (today, nimbus security triage)",
  );
}

interface TriageParams {
  readonly finding: string;
  readonly verb: TriageVerb;
  readonly flags: TriageFlags;
}

const PARAM_KEYS: ReadonlySet<string> = new Set([
  "finding",
  "verb",
  "reason",
  "resolution",
  "revoked",
  "note",
]);
const FINDING_MAX = 1024;
const REASON_MAX = 64;

function bad(message: string): SecurityTriageRpcError {
  return new SecurityTriageRpcError(-32602, `security.triage: ${message}`);
}

function optionalString(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw bad(`${key} must be a string`);
  return v;
}

function parseFlags(rec: Record<string, unknown>): TriageFlags {
  const reason = optionalString(rec, "reason");
  if (reason !== undefined && (reason === "" || reason.length > REASON_MAX)) {
    throw bad(`reason must be 1 to ${String(REASON_MAX)} characters`);
  }
  const resolution = optionalString(rec, "resolution");
  if (
    resolution !== undefined &&
    !(HOTSPOT_RESOLUTIONS as readonly string[]).includes(resolution)
  ) {
    throw bad(`resolution must be one of: ${HOTSPOT_RESOLUTIONS.join(", ")}`);
  }
  const revoked = rec["revoked"];
  if (revoked !== undefined && typeof revoked !== "boolean") throw bad("revoked must be a boolean");
  const note = optionalString(rec, "note");
  return {
    ...(reason === undefined ? {} : { reason }),
    ...(resolution === undefined ? {} : { resolution: resolution as HotspotResolution }),
    ...(revoked === undefined ? {} : { revoked }),
    ...(note === undefined ? {} : { note }),
  };
}

function parseParams(params: unknown): TriageParams {
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw bad("params must be an object");
  }
  const rec = params as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!PARAM_KEYS.has(key)) throw bad(`unknown param ${JSON.stringify(key)}`);
  }
  const finding = rec["finding"];
  if (typeof finding !== "string" || finding === "" || finding.length > FINDING_MAX) {
    throw bad(`finding must be a non-empty string of at most ${String(FINDING_MAX)} characters`);
  }
  const verb = rec["verb"];
  if (typeof verb !== "string" || !(TRIAGE_VERBS as readonly string[]).includes(verb)) {
    throw bad(`verb must be one of: ${TRIAGE_VERBS.join(", ")}`);
  }
  return { finding, verb: verb as TriageVerb, flags: parseFlags(rec) };
}

const NON_HUMAN_REASON =
  "only a person can approve a security triage, and this answer did not come from one; nothing was sent";
const ERROR_TEXT_MAX = 500;

/** A vendor error the tool reported (`isError: true`), as its text; `undefined` when there is none. */
function reportedError(result: unknown): string | undefined {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return undefined;
  const rec = result as Record<string, unknown>;
  if (rec["isError"] !== true) return undefined;
  try {
    beforeReplyJson(result);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return "the connector reported an error";
}

/** GitGuardian's `note: "failed: …"`: the status changed but the note was not posted. */
function partialOf(actionType: string, result: unknown): string | undefined {
  if (serviceOf(actionType) !== "gitguardian") return undefined;
  let note: string | undefined;
  try {
    note = stringAt(beforeReplyJson(result), ["note"]);
  } catch {
    return undefined;
  }
  if (note === undefined) return undefined;
  if (!note.startsWith("failed")) return undefined;
  // The connector writes `failed: <status>` or `failed: request`; anything else reads as `failed`.
  return /^failed: (\d{3}|request)$/.test(note) ? note : "failed";
}

function failed(message: string): SecurityTriageRpcError {
  // Control characters become spaces; bidi, format and line-separator characters are dropped (the brief's rule).
  const text = stripLineStructureChars(message.replaceAll(/\p{Cc}/gu, " ")).slice(
    0,
    ERROR_TEXT_MAX,
  );
  return new SecurityTriageRpcError(-32000, `ERR_SECURITY_TRIAGE_FAILED: ${text}`);
}

async function runAction(
  ctx: SecurityTriageRpcCtx,
  clientId: string,
  action: PlannedAction,
): Promise<{ result: ActionResult; nonHuman: boolean; asked: boolean }> {
  let nonHuman = false;
  let asked = false;
  const executor = ctx.makeExecutor({
    clientId,
    onNonHuman: () => {
      nonHuman = true;
    },
    onAsk: () => {
      asked = true;
    },
  });
  try {
    const result = await executor.execute(action);
    return { result, nonHuman, asked };
  } catch (err) {
    throw failed(err instanceof Error ? err.message : String(err));
  }
}

async function triage(
  p: TriageParams,
  ctx: SecurityTriageRpcCtx,
  clientId: string,
): Promise<SecurityTriageReply> {
  const found = resolveTriageFinding(ctx.db, p.finding, ctx.projectRepos());
  if (!found.ok) {
    return {
      outcome: "refused",
      finding: found.itemId ?? p.finding,
      actionType: found.actionType ?? null,
      reason: found.reason,
    };
  }
  const { itemId, actionType, targetKey } = found;
  const sonarCloud = needsSonarBase(targetKey, p.verb, p.flags)
    ? isSonarCloudBase(await ctx.sonarqubeBase())
    : false;
  const built = triageVerbInput(targetKey, found.input, p.verb, p.flags, { sonarCloud });
  if (!built.ok) return { outcome: "refused", finding: itemId, actionType, reason: built.reason };
  const row = connectorWriteRowByActionType(actionType);
  const action: PlannedAction = {
    type: row.actionType,
    payload: {
      mcpToolId: mcpClientToolKey(serviceOf(row.actionType), row.toolId),
      input: built.input,
    },
  };
  const { result, nonHuman, asked } = await runAction(ctx, clientId, action);
  if (result.status === "rejected") {
    // No prompt was put to the owner: a before-state guard (or another pre-prompt check) refused the write.
    if (!asked && !nonHuman) {
      return { outcome: "refused", finding: itemId, actionType, reason: result.reason };
    }
    return {
      outcome: "rejected",
      finding: itemId,
      actionType,
      reason: nonHuman ? NON_HUMAN_REASON : result.reason,
    };
  }
  const vendorError = reportedError(result.result);
  if (vendorError !== undefined) throw failed(vendorError);
  const partial = partialOf(actionType, result.result);
  return {
    outcome: "executed",
    finding: itemId,
    actionType,
    ...(partial === undefined ? {} : { partial }),
  };
}

export async function dispatchSecurityTriageRpc(
  method: string,
  params: unknown,
  ctx: SecurityTriageRpcCtx,
  caller: SecurityTriageCaller,
): Promise<{ kind: "miss" } | { kind: "hit"; value: SecurityTriageReply }> {
  if (method !== SECURITY_TRIAGE_METHOD) return { kind: "miss" };
  requireSecurityOwnerKind(caller.kind);
  const p = parseParams(params);
  if (caller.clientId === undefined || caller.clientId === "") {
    throw bad("no connection to ask the owner on");
  }
  if (!ctx.ready()) {
    throw new SecurityTriageRpcError(
      -32000,
      "ERR_SECURITY_TRIAGE_UNAVAILABLE: this gateway has no security triage executor (a demo gateway never has one)",
    );
  }
  return { kind: "hit", value: await triage(p, ctx, caller.clientId) };
}
