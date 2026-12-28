/** The parameters, services and refusal mapping of the methods that propose or run a step. */

import { IncidentError } from "../../incident/assemble.ts";
import { type Remediation, RemediationError } from "../../incident/remediation.ts";
import { RunbookError, type Runbooks } from "../../runbook/runbook-run.ts";
import { type IncidentRpcCaller, type IncidentRpcCtx, IncidentRpcError } from "./context.ts";

export function remediationOf(ctx: IncidentRpcCtx): Remediation {
  if (ctx.remediation === undefined) {
    throw new IncidentRpcError(
      -32000,
      "ERR_REMEDIATION_UNAVAILABLE: this gateway has no remediation service",
    );
  }
  return ctx.remediation;
}

/** A remediation refusal as the owner reads it: `<CODE>: <message>`, a params error. */
export async function remediationCall<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof RemediationError) {
      throw new IncidentRpcError(-32602, `${e.code}: ${e.message}`);
    }
    if (e instanceof IncidentError) throw new IncidentRpcError(-32602, `${e.code}: ${e.message}`);
    throw e;
  }
}

export function runbooksOf(ctx: IncidentRpcCtx): Runbooks {
  if (ctx.runbooks === undefined) {
    throw new IncidentRpcError(
      -32000,
      "ERR_RUNBOOK_UNAVAILABLE: this gateway has no runbook service",
    );
  }
  return ctx.runbooks;
}

/** A runbook refusal as the owner reads it: `<CODE>: <message>`, a params error. */
export async function runbookCall<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof RunbookError) throw new IncidentRpcError(-32602, `${e.code}: ${e.message}`);
    throw e;
  }
}

export function parseRunbookName(method: string, p: Record<string, unknown>): string {
  const raw = p["runbook"];
  if (typeof raw !== "string" || raw === "" || raw.length > 64) {
    throw new IncidentRpcError(-32602, `${method}: runbook must be a non-empty string`);
  }
  return raw;
}

export function parseStep(method: string, p: Record<string, unknown>): number {
  const raw = p["step"];
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 50) {
    throw new IncidentRpcError(-32602, `${method}: step must be an integer 1..50`);
  }
  return raw;
}

export function parseProposalId(method: string, p: Record<string, unknown>): string {
  const raw = p["proposalId"];
  if (typeof raw !== "string" || raw === "" || raw.length > 64) {
    throw new IncidentRpcError(-32602, `${method}: proposalId must be a non-empty string`);
  }
  return raw;
}

export function callerClient(method: string, caller: IncidentRpcCaller): string {
  if (caller.clientId === undefined || caller.clientId === "") {
    throw new IncidentRpcError(-32602, `${method}: no connection to ask the owner on`);
  }
  return caller.clientId;
}
