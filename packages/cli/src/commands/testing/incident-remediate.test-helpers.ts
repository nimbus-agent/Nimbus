import type { ProposalLike, ProposalsReply } from "../incident-remediate.ts";

export const REC = "inc_0123456789abcdef";
export const PRP = "prp_0123456789abcdef";
export const ACT = "act_0123456789abcdef";

export function proposal(over: Partial<ProposalLike> = {}): ProposalLike {
  return {
    id: PRP,
    kind: "rollback_deploy",
    toolId: "argocd_app_rollback",
    input: { name: "pay-app", id: 6 },
    evidence: {
      rule: "deploy_before_open:argocd_history",
      items: ["deployment:d1", "argocd:pay-app"],
      blast: {
        service: "payments",
        environment: "prod",
        dependents: ["checkout", "web"],
        dependentsTruncated: false,
      },
      confidence: {
        terms: [
          { name: "deploy_in_window", weight: 40, met: true },
          { name: "deploy_env_bound", weight: 20, met: true },
          { name: "prior_success", weight: 25, met: false },
          { name: "recency", weight: 15, met: true },
        ],
        total: 75,
      },
      dryRun: "no dry run available; the preview shows the target's current state",
      target: "pay-app",
    },
    confidence: 75,
    reversibility: "reversible",
    irreversibleReason: null,
    status: "proposed",
    actionId: null,
    undoStatus: null,
    undoable: false,
    expiresAtMs: 1,
    ...over,
  };
}

export function reply(over: Partial<ProposalsReply> = {}): ProposalsReply {
  return {
    recordId: REC,
    version: 3,
    advisory: false,
    proposals: [proposal()],
    unavailable: [{ kind: "flag_revert", code: "flag_no_history", reason: "no flag history" }],
    ...over,
  };
}
