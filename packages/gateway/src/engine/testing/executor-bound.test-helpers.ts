import { expect } from "bun:test";
import {
  SYNTH_PREPARE_IDS,
  SYNTH_REPLY,
  synthBoundRow,
} from "../../connectors/connector-writes/bound-fixtures.test-helpers.ts";
import type { ConnectorWriteRow } from "../../connectors/connector-writes/types.ts";
import type { EgressSink } from "../../egress/egress-ledger.ts";
import type { EgressEntry } from "../../egress/egress-record.ts";
import {
  type ExecutorDelegationDep,
  type ExecutorPolicyDep,
  NO_POLICY_OVERLAY,
  ToolExecutor,
  type WriteTable,
} from "../executor.ts";
import type {
  ActionResult,
  ConfirmedApprovalRequest,
  ConfirmedApprovalResult,
  PlannedAction,
} from "../types.ts";

export const DIR = "prod";
export const DIGEST = SYNTH_REPLY.digest;
export const CONFIRM_TEXT = "iac/prod";

/** The act door's shape. */
export const NESTED: PlannedAction = {
  type: "iac.terraform.apply",
  payload: { mcpToolId: "iac_synth_apply", input: { dir: DIR } },
};
/** A flat payload (found by type alone). */
export const FLAT: PlannedAction = { type: "iac.terraform.apply", payload: { dir: DIR } };

export interface Harness {
  readonly exec: ToolExecutor;
  readonly log: string[];
  readonly prompts: string[];
  readonly details: unknown[];
  readonly confirmed: ConfirmedApprovalRequest[];
  readonly audits: Array<{ actionType: string; hitlStatus: string; actionJson: string }>;
  readonly egress: EgressEntry[];
  readonly dispatched: PlannedAction[];
}

export interface HarnessOptions {
  readonly row?: ConnectorWriteRow;
  readonly extraRows?: readonly ConnectorWriteRow[];
  readonly approve?: boolean;
  readonly typed?: string;
  readonly prepareReply?: () => Promise<unknown> | unknown;
  readonly writeReply?: unknown;
  readonly delegation?: ExecutorDelegationDep;
  readonly policy?: ExecutorPolicyDep;
  readonly table?: WriteTable | "none";
}

export function harness(o: HarnessOptions = {}): Harness {
  const row = o.row ?? synthBoundRow(3);
  const log: string[] = [];
  const prompts: string[] = [];
  const details: unknown[] = [];
  const confirmed: ConfirmedApprovalRequest[] = [];
  const audits: Harness["audits"] = [];
  const egress: EgressEntry[] = [];
  const dispatched: PlannedAction[] = [];
  const table: WriteTable | undefined =
    o.table === "none"
      ? undefined
      : (o.table ?? { rows: [row, ...(o.extraRows ?? [])], prepareToolIds: SYNTH_PREPARE_IDS });
  const sink: EgressSink = {
    append: (e) => {
      egress.push(e);
      log.push(`egress:${e.destination}:${e.resultStatus}`);
    },
  };
  const consent = {
    requestApproval: async (prompt: string, d?: Record<string, unknown>) => {
      log.push("prompt");
      prompts.push(prompt);
      details.push(d);
      return { approved: o.approve ?? true, answerSource: "human" as const };
    },
    requestConfirmedApproval: async (
      req: ConfirmedApprovalRequest,
    ): Promise<ConfirmedApprovalResult> => {
      log.push("prompt:confirmed");
      confirmed.push(req);
      return {
        approved: o.approve ?? true,
        typed: o.typed ?? CONFIRM_TEXT,
        answerSource: "human" as const,
      };
    },
  };
  const exec = new ToolExecutor(
    consent,
    {
      recordAudit: (e) => {
        audits.push({
          actionType: e.actionType,
          hitlStatus: e.hitlStatus,
          actionJson: e.actionJson,
        });
        log.push(`audit:${e.actionType}:${e.hitlStatus}`);
      },
    },
    {
      dispatch: async (a) => {
        dispatched.push(a);
        log.push(`dispatch:${a.type}`);
        if (a.type.endsWith(".write.prepare")) {
          return o.prepareReply === undefined ? SYNTH_REPLY : o.prepareReply();
        }
        return o.writeReply ?? { applied: true };
      },
    },
    o.delegation,
    sink,
    o.policy ?? NO_POLICY_OVERLAY,
    undefined,
    undefined,
    table,
  );
  return { exec, log, prompts, details, confirmed, audits, egress, dispatched };
}

/** The write's dispatches (everything that is not a prepare read). */
export function writesOf(h: Harness): PlannedAction[] {
  return h.dispatched.filter((a) => !a.type.endsWith(".write.prepare"));
}

export function inputOf(a: PlannedAction | undefined): Record<string, unknown> {
  const p = a?.payload;
  if (p === undefined) throw new Error("no payload");
  const nested = p["input"];
  return (typeof nested === "object" && nested !== null ? nested : p) as Record<string, unknown>;
}

export function rejectedWith(r: ActionResult, reason: string): void {
  expect(r.status).toBe("rejected");
  if (r.status === "rejected") expect(r.reason).toBe(reason);
}

export function lastAuditJson(h: Harness): Record<string, unknown> {
  const last = h.audits.at(-1);
  if (last === undefined) throw new Error("no audit row");
  return JSON.parse(last.actionJson) as Record<string, unknown>;
}
