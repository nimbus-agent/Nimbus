import { SYNTH_REPLY } from "../../connectors/connector-writes/bound-fixtures.test-helpers.ts";
import type { EgressSink } from "../../egress/egress-ledger.ts";
import type { EgressEntry } from "../../egress/egress-record.ts";
import type { BeforeStateRunner } from "../before-state.ts";
import {
  type ExecutorDelegationDep,
  NO_POLICY_OVERLAY,
  ToolExecutor,
  type WriteTable,
} from "../executor.ts";
import type {
  ConfirmedApprovalRequest,
  ConfirmedApprovalResult,
  ConsentChannel,
  PlannedAction,
} from "../types.ts";

export const LINK = Object.freeze({ id: "inc_0123456789abcdef", version: 2 });
export const PREFIX = '{"incident":{"id":"inc_0123456789abcdef","version":2}';

export const MERGE_TEXT = "github/merge acme/api#42";
export const PLAIN: PlannedAction = { type: "email.send", payload: { to: "a@b.c" } };

type Audit = { actionType: string; hitlStatus: string; actionJson: string };

export interface Harness {
  readonly exec: ToolExecutor;
  readonly prompts: string[];
  readonly confirmed: ConfirmedApprovalRequest[];
  readonly audits: Audit[];
  readonly egress: EgressEntry[];
  readonly dispatched: PlannedAction[];
}

interface Options {
  readonly approve?: boolean;
  readonly typed?: string;
  readonly delegation?: ExecutorDelegationDep;
  readonly runner?: BeforeStateRunner;
  readonly table?: WriteTable;
  readonly standing?: ConstructorParameters<typeof ToolExecutor>[7];
  readonly onPrepare?: () => unknown;
}

export function harness(o: Options = {}): Harness {
  const prompts: string[] = [];
  const confirmed: ConfirmedApprovalRequest[] = [];
  const audits: Audit[] = [];
  const egress: EgressEntry[] = [];
  const dispatched: PlannedAction[] = [];
  const consent: ConsentChannel = {
    requestApproval: async (prompt) => {
      prompts.push(prompt);
      return { approved: o.approve ?? true, answerSource: "human" as const };
    },
    requestConfirmedApproval: async (req): Promise<ConfirmedApprovalResult> => {
      confirmed.push(req);
      return {
        approved: o.approve ?? true,
        typed: o.typed ?? MERGE_TEXT,
        answerSource: "human" as const,
      };
    },
  };
  const sink: EgressSink = { append: (e) => egress.push(e) };
  const exec = new ToolExecutor(
    consent,
    {
      recordAudit: (e) =>
        audits.push({
          actionType: e.actionType,
          hitlStatus: e.hitlStatus,
          actionJson: e.actionJson,
        }),
    },
    {
      dispatch: async (a) => {
        dispatched.push(a);
        if (a.type.endsWith(".write.prepare")) return SYNTH_REPLY;
        return { ok: true };
      },
    },
    o.delegation,
    sink,
    NO_POLICY_OVERLAY,
    undefined,
    o.standing ?? { beforeState: o.runner, userMcpWriteGrants: () => [] },
    o.table,
  );
  return { exec, prompts, confirmed, audits, egress, dispatched };
}

export const linked = (
  a: PlannedAction,
  link: NonNullable<PlannedAction["incident"]> = LINK,
): PlannedAction => ({
  ...a,
  incident: link,
});

export const rowOf = (h: Harness, i = h.audits.length - 1): string => h.audits[i]?.actionJson ?? "";
