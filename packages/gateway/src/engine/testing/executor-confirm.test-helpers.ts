import type { EgressSink } from "../../egress/egress-ledger.ts";
import type { EgressEntry } from "../../egress/egress-record.ts";
import type { BeforeStateRunner } from "../before-state.ts";
import { type ExecutorDelegationDep, NO_POLICY_OVERLAY, ToolExecutor } from "../executor.ts";
import type {
  ConfirmedApprovalRequest,
  ConfirmedApprovalResult,
  ConsentChannel,
  PlannedAction,
} from "../types.ts";

export const TEXT = "github/merge acme/api#42";

/** A real Wave 4 mesh row: the act door's shape (`mcpToolId` + `input`). */
export const MERGE: PlannedAction = {
  type: "github.pr.merge",
  payload: { mcpToolId: "github_pr_merge", input: { owner: "acme", repo: "api", pullNumber: 42 } },
};

interface Harness {
  readonly exec: ToolExecutor;
  readonly plain: string[];
  readonly confirmed: ConfirmedApprovalRequest[];
  readonly audits: Array<{ hitlStatus: string; actionJson: string }>;
  readonly egress: EgressEntry[];
  readonly dispatched: PlannedAction[];
}

export function harness(opts: {
  /** The confirm channel's answer; `"absent"` builds a channel with no `requestConfirmedApproval`. */
  readonly confirmAnswer?: Omit<ConfirmedApprovalResult, "answerSource"> | "absent";
  readonly plainAnswer?: boolean;
  readonly delegation?: ExecutorDelegationDep;
  readonly runner?: BeforeStateRunner;
}): Harness {
  const plain: string[] = [];
  const confirmed: ConfirmedApprovalRequest[] = [];
  const audits: Array<{ hitlStatus: string; actionJson: string }> = [];
  const egress: EgressEntry[] = [];
  const dispatched: PlannedAction[] = [];
  const answer = opts.confirmAnswer ?? { approved: true, typed: TEXT };
  const consent: ConsentChannel = {
    requestApproval: async (prompt) => {
      plain.push(prompt);
      return { approved: opts.plainAnswer ?? true, answerSource: "human" as const };
    },
    ...(answer === "absent"
      ? {}
      : {
          requestConfirmedApproval: async (req: ConfirmedApprovalRequest) => {
            confirmed.push(req);
            return { ...answer, answerSource: "human" as const };
          },
        }),
  };
  const sink: EgressSink = { append: (e) => egress.push(e) };
  const exec = new ToolExecutor(
    consent,
    { recordAudit: (e) => audits.push({ hitlStatus: e.hitlStatus, actionJson: e.actionJson }) },
    {
      dispatch: async (a) => {
        dispatched.push(a);
        return { ok: true };
      },
    },
    opts.delegation,
    sink,
    NO_POLICY_OVERLAY,
    undefined,
    { beforeState: opts.runner, userMcpWriteGrants: () => [] },
  );
  return { exec, plain, confirmed, audits, egress, dispatched };
}

export function auditOf(h: Harness): Record<string, unknown> {
  const last = h.audits.at(-1);
  if (last === undefined) throw new Error("no audit row");
  return JSON.parse(last.actionJson) as Record<string, unknown>;
}
