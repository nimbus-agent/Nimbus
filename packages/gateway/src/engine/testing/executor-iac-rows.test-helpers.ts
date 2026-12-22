import { expect } from "bun:test";
import type { EgressEntry } from "../../egress/egress-record.ts";
import type { BoundWriteCapabilities, SettledWrite } from "../bound-write-capabilities.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "../executor.ts";
import type {
  ActionResult,
  ConfirmedApprovalRequest,
  ConfirmedApprovalResult,
  PlannedAction,
} from "../types.ts";

export const WD = "/srv/infra/prod";
export const PLAN_FILE = "/runs/approved/r1/p1/plan.tfplan";
export const PLAN_HASH = "a".repeat(64);
export const ARN =
  "arn:aws:cloudformation:eu-west-1:123456789012:changeSet/nimbus-x/00000000-0000-0000-0000-000000000000";
export const PLAN = {
  lines: [
    "Deletes: 1, Replaces: 0, Creates: 0, Updates: 0",
    "  - aws_s3_bucket.old",
    "End of plan: 1 changes (1 deletes, 0 replaces)",
  ],
  text: "x",
  bytes: 1,
  sha256: "b".repeat(64),
  changeCount: 1,
  deleteCount: 1,
} as const;
export const TEMPLATE_50K = `# ${"x".repeat(50_000)}\nResources:\n  B:\n    Type: AWS::S3::Bucket\n`;
export const CFN_DEPLOY: PlannedAction = {
  type: "iac.cloudformation.deploy",
  payload: {
    mcpToolId: "iac_iac_cloudformation_deploy",
    input: {
      stackName: "prod-stack",
      templateBody: TEMPLATE_50K,
      capabilities: ["CAPABILITY_IAM"],
    },
  },
};

interface Harness {
  readonly exec: ToolExecutor;
  readonly log: string[];
  readonly prompts: string[];
  readonly confirmed: ConfirmedApprovalRequest[];
  readonly audits: Array<{ actionType: string; hitlStatus: string; actionJson: string }>;
  readonly egress: EgressEntry[];
  readonly dispatched: PlannedAction[];
  readonly settleWorkdirs: Array<string | undefined>;
  readonly preflightInputs: Array<Record<string, unknown>>;
}

interface Options {
  readonly approve?: boolean;
  readonly typed?: string;
  readonly channel?: "typed" | "plain-only";
  readonly caps?: "none";
  /** The real path the preflight capability resolved the working directory to. */
  readonly resolved?: string;
  readonly prepareReply?: (a: PlannedAction) => unknown;
  readonly settleThrows?: boolean;
  readonly cleanup?: () => Promise<void>;
}

export function harness(o: Options = {}): Harness {
  const log: string[] = [];
  const prompts: string[] = [];
  const confirmed: ConfirmedApprovalRequest[] = [];
  const audits: Harness["audits"] = [];
  const egress: EgressEntry[] = [];
  const dispatched: PlannedAction[] = [];
  const settleWorkdirs: Array<string | undefined> = [];
  const preflightInputs: Array<Record<string, unknown>> = [];
  const defaultReply = (a: PlannedAction): unknown => {
    const tool = String(a.payload?.["mcpToolId"]);
    if (tool.endsWith("show_json")) return { planJson: "{}", planSha256: PLAN_HASH };
    if (tool.endsWith("changeset_create")) return { changeSetId: "arn:forged" };
    return {
      planId: "p".repeat(32),
      planFile: "/staging/forged.tfplan",
      planSha256: "f".repeat(64),
    };
  };
  const capabilities: BoundWriteCapabilities | undefined =
    o.caps === "none"
      ? undefined
      : {
          preflight: async (_id, input) => {
            preflightInputs.push(structuredClone({ ...input }));
            return {
              ok: true,
              release: () => log.push("release"),
              ...(o.resolved === undefined ? {} : { workingDirectory: o.resolved }),
            };
          },
          settle: async (id, ctx): Promise<SettledWrite> => {
            log.push(`settle:${id}`);
            settleWorkdirs.push(ctx.workingDirectory);
            if (o.settleThrows === true) throw new Error("boom");
            const cleanup = o.cleanup ?? (async () => void log.push("cleanup"));
            if (ctx.settle === "iac-terraform") {
              await ctx.showPlan?.({ workingDirectory: WD, planFile: PLAN_FILE });
              return {
                values: { planFile: PLAN_FILE, planSha256: PLAN_HASH },
                fields: [{ label: "Plan SHA-256", value: PLAN_HASH }],
                plan: PLAN,
                cleanup,
              };
            }
            return {
              values: { changeSetId: ARN },
              fields: [{ label: "Stack", value: "prod-stack" }],
              plan: PLAN,
              cleanup,
            };
          },
        };
  const consent =
    o.channel === "plain-only"
      ? {
          requestApproval: async (p: string) => {
            log.push("prompt");
            prompts.push(p);
            return { approved: true, answerSource: "human" as const };
          },
        }
      : {
          requestApproval: async () => ({ approved: true, answerSource: "human" as const }),
          requestConfirmedApproval: async (
            req: ConfirmedApprovalRequest,
          ): Promise<ConfirmedApprovalResult> => {
            log.push("prompt:confirmed");
            prompts.push(req.prompt);
            confirmed.push(req);
            return {
              approved: o.approve ?? true,
              typed: o.typed ?? req.confirmText,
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
        log.push(`dispatch:${a.type}:${String(a.payload?.["mcpToolId"])}`);
        if (a.type.endsWith(".write.prepare")) return (o.prepareReply ?? defaultReply)(a);
        return { ok: true };
      },
      ...(capabilities === undefined ? {} : { boundWriteCapabilities: capabilities }),
    },
    undefined,
    {
      append: (e) => {
        egress.push(e);
      },
    },
    NO_POLICY_OVERLAY,
  );
  return {
    exec,
    log,
    prompts,
    confirmed,
    audits,
    egress,
    dispatched,
    settleWorkdirs,
    preflightInputs,
  };
}

export const writesOf = (h: Harness): PlannedAction[] =>
  h.dispatched.filter((a) => !a.type.endsWith(".write.prepare"));
export const inputOf = (a: PlannedAction | undefined): Record<string, unknown> =>
  (a?.payload?.["input"] ?? {}) as Record<string, unknown>;

export function rejectedWith(r: ActionResult, reason: string): void {
  expect(r.status).toBe("rejected");
  if (r.status === "rejected") expect(r.reason).toBe(reason);
}
