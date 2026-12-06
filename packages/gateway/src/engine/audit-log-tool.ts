/**
 * The `getAuditLog` agent tool and its offer (I63, Phase 8.5, owner ruling 2026-12-06).
 *
 * The tool hands the model recent audit rows, `actionJson` passed through `redactAuditPayload`. It is
 * offered only on a turn whose request context carries `auditLogToolOffered: true`, which the IPC entry
 * sets from the connection's declared kind (`AUDIT_LOG_TOOL_OFFER_BY_KIND`: `cli`, `ui`, `editor`). Every
 * other turn, an `mcp` or undeclared asker, ChatOps and any run outside an IPC entry included, is not
 * offered it, and a stale call returns no rows. The decision is the context flag's presence, never a
 * kind lookup here.
 */
import { createTool } from "@mastra/core/tools";

import { redactAuditPayload } from "../audit/format-audit-payload.ts";
import { asRecord } from "../connectors/unknown-record.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { agentRequestContext } from "./agent-request-context.ts";

export const AUDIT_LOG_TOOL_ID = "getAuditLog";

/** Whether THIS turn was offered the audit-log tool: only a literal `true` set at the IPC entry. */
export function auditLogToolOffered(): boolean {
  return agentRequestContext.getStore()?.auditLogToolOffered === true;
}

/** `tools` without `getAuditLog` unless this turn was offered it. */
export function withoutUnofferedAuditLogTool<T extends Record<string, unknown>>(tools: T): T {
  if (auditLogToolOffered()) return tools;
  const { [AUDIT_LOG_TOOL_ID]: _withheld, ...rest } = tools;
  return rest as T;
}

/** The tool itself. Re-checks the offer per call, so a stale call reads nothing. */
export function createAuditLogTool(localIndex: Pick<LocalIndex, "listAudit">) {
  return createTool({
    id: AUDIT_LOG_TOOL_ID,
    description: "Return recent HITL audit rows from the local index (newest first).",
    execute: (inputData: unknown) =>
      Promise.try(() => {
        if (!auditLogToolOffered()) return { entries: [] };
        const q = asRecord(inputData) ?? {};
        const limit =
          typeof q["limit"] === "number" && Number.isFinite(q["limit"])
            ? Math.min(1000, Math.max(1, Math.floor(q["limit"])))
            : 20;
        const entries = localIndex.listAudit(limit).map((row) => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(row.actionJson) as unknown;
          } catch {
            parsed = row.actionJson;
          }
          return { ...row, actionJson: redactAuditPayload(parsed) };
        });
        return { entries };
      }),
  });
}
