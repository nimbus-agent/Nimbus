import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { CONNECTOR_WRITE_ROWS } from "../../connectors/connector-writes/index.ts";
import type { ConnectorWriteRow } from "../../connectors/connector-writes/types.ts";
import { appendAuditEntry } from "../../db/audit-chain.ts";
import { makeEgressSink } from "../../egress/egress-ledger.ts";
import { openMigratedMemoryDb } from "../../index/migrated-db-template.ts";
import { createBeforeStateRunner } from "../before-state.ts";
import type { BoundWriteCapabilities } from "../bound-write-capabilities.ts";
import { NO_POLICY_OVERLAY, ToolExecutor, type WriteTable } from "../executor.ts";
import type { AgentProposer, ConfirmedApprovalRequest, PlannedAction } from "../types.ts";

export const CAPTURE_ID = `cap_${"ab12".repeat(8)}`;

export function proposerOf(label: string | null, captureId = CAPTURE_ID): AgentProposer {
  return {
    door: "agent",
    captureId,
    label,
    labelSource: "declared",
    summary: "SUMMARY-MARKER",
    createdAt: 0,
    expiresAt: 60_000,
  };
}

export const INPUT = { projectKey: "ENG", summary: "Fix login" };

export function agentAction(
  type = "jira.issue.create",
  tool = "jira_issue_create",
  input: Record<string, unknown> = INPUT,
  label: string | null = "claude-desktop",
  captureId = CAPTURE_ID,
): PlannedAction {
  return {
    type,
    origin: "agent",
    proposer: proposerOf(label, captureId),
    payload: { mcpToolId: tool, input },
  };
}

export interface Rig {
  readonly exec: ToolExecutor;
  readonly dispatched: PlannedAction[];
  /** How many times the owner was asked (either prompt). */
  readonly prompts: () => number;
}

export interface AuditRow {
  action_type: string;
  hitl_status: string;
  action_json: string;
  session_id: string | null;
}
export interface EgressRow {
  source_type: string;
  source_id: string | null;
  method: string;
  payload_summary: string;
  hitl_status: string;
  result_status: string;
}

export const prefixOf = (type: string, p: AgentProposer): string =>
  `{"action":{"type":${JSON.stringify(type)},"proposer":${JSON.stringify({
    door: p.door,
    captureId: p.captureId,
    label: p.label,
    labelSource: p.labelSource,
  })},`;

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupExecutorAgentProofTests() {
  let db: Database;

  beforeEach(() => {
    db = openMigratedMemoryDb();
  });

  afterEach(() => {
    db.close();
  });

  function rig(
    opts: {
      readonly reply?: (a: PlannedAction) => unknown;
      readonly table?: readonly ConnectorWriteRow[];
      readonly withBefore?: boolean;
      readonly writeTable?: WriteTable;
      readonly capabilities?: BoundWriteCapabilities;
      readonly approve?: boolean;
    } = {},
  ): Rig {
    const dispatched: PlannedAction[] = [];
    let prompted = 0;
    const confirmedReq: ConfirmedApprovalRequest[] = [];
    const exec = new ToolExecutor(
      {
        requestApproval: async () => {
          prompted += 1;
          return { approved: opts.approve ?? true, answerSource: "human" as const };
        },
        requestConfirmedApproval: async (req: ConfirmedApprovalRequest) => {
          prompted += 1;
          confirmedReq.push(req);
          return {
            approved: opts.approve ?? true,
            typed: req.confirmText,
            answerSource: "human" as const,
          };
        },
      },
      { recordAudit: (e) => appendAuditEntry(db, { ...e, timestamp: e.timestamp }) },
      {
        dispatch: async (a) => {
          dispatched.push(a);
          return opts.reply === undefined ? { ok: true } : opts.reply(a);
        },
        ...(opts.capabilities === undefined ? {} : { boundWriteCapabilities: opts.capabilities }),
      },
      undefined,
      makeEgressSink(db),
      NO_POLICY_OVERLAY,
      () => "team",
      opts.withBefore === true
        ? { beforeState: createBeforeStateRunner({ rows: opts.table ?? CONNECTOR_WRITE_ROWS }) }
        : {},
      opts.writeTable,
    );
    return { exec, dispatched, prompts: () => prompted };
  }

  const auditRows = (): AuditRow[] =>
    db
      .query("SELECT action_type, hitl_status, action_json, session_id FROM audit_log ORDER BY id")
      .all() as AuditRow[];

  const egressRows = (): EgressRow[] =>
    db
      .query(
        "SELECT source_type, source_id, method, payload_summary, hitl_status, result_status FROM egress_ledger ORDER BY id",
      )
      .all() as EgressRow[];

  return {
    get db() {
      return db;
    },
    rig,
    auditRows,
    egressRows,
  };
}
