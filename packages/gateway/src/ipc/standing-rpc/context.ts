/** What the `standing.*` methods are given, their refusals, and how they read ids from a request. */

import type { Database } from "bun:sqlite";
import type { OwnerApproval } from "../../engine/owner-only-approval.ts";
import type { PlannedAction } from "../../engine/types.ts";
import { getRule } from "../../standing/standing-rule-store.ts";
import type { StandingRule } from "../../standing/standing-rule-types.ts";
import {
  getSuggestion,
  type StandingSuggestion,
} from "../../standing/standing-suggestion-store.ts";
import type { ClientKind } from "../server/client-kind.ts";
import { RpcMethodError } from "../server/rpc-error.ts";

export interface StandingRpcCtx {
  readonly db: Database;
  /** The connection's declared kind (`ctx.getClientKind(clientId)`), never a param. */
  readonly callerKind: ClientKind;
  /** The live org policy verdict (absent accessor = off, fail closed). */
  readonly policyAllows: () => boolean;
  /** Asks the LOCAL owner (no delegation); human answers only. */
  readonly askOwner: (action: PlannedAction) => Promise<OwnerApproval>;
  /** Writes an audit row for a narrowing (pause / revoke). */
  readonly recordNarrowing: (actionType: string, actionJson: string) => void;
  /** Whether an action type is in the executor's frozen HITL set (the eligibility check reads it). */
  readonly frozenHitl: (actionType: string) => boolean;
  readonly now?: () => number;
}

export const ERR = (code: string, message: string): RpcMethodError =>
  new RpcMethodError(-32001, message, { code });

export function recordOf(params: unknown): Record<string, unknown> {
  return typeof params === "object" && params !== null && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {};
}

export function idOf(params: unknown): string {
  const id = recordOf(params)["id"];
  if (typeof id !== "string" || !/^sr_[0-9a-f]{16}$/.test(id)) {
    throw ERR("ERR_STANDING_BAD_ID", "id must be a rule id such as sr_0123456789abcdef");
  }
  return id;
}

export function requireRule(db: Database, id: string): StandingRule {
  const rule = getRule(db, id);
  if (rule === undefined) throw ERR("ERR_STANDING_NOT_FOUND", "no such rule");
  return rule;
}

export function suggestionIdOf(raw: unknown): string {
  if (typeof raw !== "string" || !/^ss_[0-9a-f]{16}$/.test(raw)) {
    throw ERR("ERR_STANDING_BAD_ID", "id must be a suggestion id such as ss_0123456789abcdef");
  }
  return raw;
}

export function requireSuggestion(db: Database, id: string): StandingSuggestion {
  const s = getSuggestion(db, id);
  if (s === undefined) throw ERR("ERR_STANDING_NOT_FOUND", "no such suggestion");
  return s;
}
