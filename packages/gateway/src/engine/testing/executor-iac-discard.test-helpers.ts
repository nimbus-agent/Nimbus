import { expect } from "bun:test";
import { IAC_DISCARD } from "../../connectors/connector-writes/iac-limits.ts";
import { PREPARE_TOOL_IDS } from "../../connectors/connector-writes/prepare-tools.ts";
import type { ConnectorWriteRow } from "../../connectors/connector-writes/types.ts";
import type { EgressEntry } from "../../egress/egress-record.ts";
import { ConsentDisconnectedError } from "../../ipc/consent.ts";
import type { BoundWriteCapabilities, SettledWrite } from "../bound-write-capabilities.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "../executor.ts";
import { PrepareRefusedError } from "../prepare-step.ts";
import type {
  ActionResult,
  ConfirmedApprovalRequest,
  ConfirmedApprovalResult,
  PlannedAction,
} from "../types.ts";

const WD = "/srv/infra/prod";
export const ARN =
  "arn:aws:cloudformation:eu-west-1:123456789012:changeSet/nimbus-x/00000000-0000-0000-0000-000000000000";
const PLAN = {
  lines: ["Deletes: 0, Replaces: 0, Creates: 1, Updates: 0", "  + B"],
  text: "x",
  bytes: 1,
  sha256: "b".repeat(64),
  changeCount: 1,
  deleteCount: 0,
} as const;
export const DISCARD_KEY = "iac_iac_cloudformation_changeset_discard";

export const CFN_DEPLOY: PlannedAction = {
  type: "iac.cloudformation.deploy",
  payload: {
    mcpToolId: "iac_iac_cloudformation_deploy",
    input: { stackName: "prod-stack", templateBody: "Resources: {}\n" },
  },
};
export const TF_APPLY: PlannedAction = {
  type: "iac.terraform.apply",
  payload: { mcpToolId: "iac_iac_terraform_apply", input: { workingDirectory: WD } },
};

type Consent = "typed" | "mismatch" | "decline" | "throws" | "disconnects" | "plain-only";

interface Options {
  readonly consent?: Consent;
  readonly writeThrows?: boolean;
  readonly discardThrows?: boolean | "non-error";
  readonly egressThrowsOnDiscard?: boolean;
  readonly settleValues?: Record<string, string>;
  readonly settleThrows?: boolean;
  /** Settle refuses with a fixed prepare reason (e.g. the plan is too large to show). */
  readonly settleRefuses?: string;
  /** What the prepare child answers; a function may throw (a failed child). */
  readonly prepareReply?: () => unknown;
  readonly noCaps?: boolean;
  readonly table?: readonly ConnectorWriteRow[];
}

export function harness(o: Options = {}) {
  const log: string[] = [];
  const confirmed: ConfirmedApprovalRequest[] = [];
  const audits: Array<{ actionType: string; hitlStatus: string; actionJson: string }> = [];
  const egress: EgressEntry[] = [];
  const dispatched: PlannedAction[] = [];
  const capabilities: BoundWriteCapabilities | undefined = o.noCaps
    ? undefined
    : {
        preflight: async () => ({ ok: true, release: () => void log.push("release") }),
        settle: async (): Promise<SettledWrite> => {
          if (o.settleThrows === true) throw new Error("boom");
          if (o.settleRefuses !== undefined) throw new PrepareRefusedError(o.settleRefuses);
          return {
            values: o.settleValues ?? { changeSetId: ARN },
            fields: [{ label: "Stack", value: "prod-stack" }],
            plan: PLAN,
            cleanup: async () => void log.push("cleanup"),
          };
        },
      };
  const consent =
    o.consent === "plain-only"
      ? { requestApproval: async () => ({ approved: true, answerSource: "human" as const }) }
      : {
          requestApproval: async () => ({ approved: true, answerSource: "human" as const }),
          requestConfirmedApproval: async (
            req: ConfirmedApprovalRequest,
          ): Promise<ConfirmedApprovalResult> => {
            log.push("prompt");
            confirmed.push(req);
            if (o.consent === "throws") throw new Error("approval timed out");
            if (o.consent === "disconnects") throw new ConsentDisconnectedError();
            if (o.consent === "decline")
              return { approved: false, typed: "", answerSource: "human" as const };
            return {
              approved: true,
              typed: o.consent === "mismatch" ? "nope" : req.confirmText,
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
          return o.prepareReply === undefined ? { changeSetId: "arn:forged" } : o.prepareReply();
        }
        if (a.type === IAC_DISCARD.actionType && o.discardThrows !== undefined) {
          if (o.discardThrows === "non-error") throw "delete-change-set failed";
          throw new Error("delete-change-set failed");
        }
        if (a.type === "iac.cloudformation.deploy" && o.writeThrows === true) {
          throw new Error("deploy exploded");
        }
        return { ok: true };
      },
      ...(capabilities === undefined ? {} : { boundWriteCapabilities: capabilities }),
    },
    undefined,
    {
      append: (e) => {
        if (o.egressThrowsOnDiscard === true && e.method === IAC_DISCARD.actionType) {
          throw new Error("ledger down");
        }
        egress.push(e);
        log.push(`egress:${e.method}`);
      },
    },
    NO_POLICY_OVERLAY,
    undefined,
    undefined,
    o.table === undefined ? undefined : { rows: o.table, prepareToolIds: PREPARE_TOOL_IDS },
  );
  return { exec, log, confirmed, audits, egress, dispatched };
}

export const discardsOf = (dispatched: readonly PlannedAction[]): PlannedAction[] =>
  dispatched.filter((a) => a.type === IAC_DISCARD.actionType);

export function rejected(r: ActionResult): void {
  expect(r.status).toBe("rejected");
}
