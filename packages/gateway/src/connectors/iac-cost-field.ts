// Phase 8 S5b: the `Cost context` field of a settled Terraform plan. Appended to the `Prepared:`
// fields, never to the plan text (whose hash is the audit's `diffSha256`, I54); informational only.
// The plan's resource list is gateway-internal and is removed here, so it never reaches IPC or the
// renderer. A reader that throws costs the owner the field, never the approval.

import type { SettledWrite } from "../engine/bound-write-capabilities.ts";
import type { IacCostContext } from "./lazy-mesh/iac-host-cost.ts";

export const COST_CONTEXT_LABEL = "Cost context";

export function withCostField(
  settled: SettledWrite,
  costContext: IacCostContext | undefined,
): SettledWrite {
  const plan = settled.plan;
  if (plan === undefined) return settled;
  const { resources, ...publicPlan } = plan;
  let value: string | undefined;
  if (costContext !== undefined && resources !== undefined && resources.length > 0) {
    try {
      value = costContext(resources);
    } catch {
      value = undefined;
    }
  }
  return {
    ...settled,
    plan: publicPlan,
    fields:
      value === undefined
        ? settled.fields
        : [...settled.fields, { label: COST_CONTEXT_LABEL, value }],
  };
}

export const AWS_CREDENTIAL_LABEL = "AWS credential";

/** Says that the run uses a temporary AWS credential and from which role (I68); nothing when it does not. */
export function withAwsCredentialField(
  settled: SettledWrite,
  note: string | undefined,
): SettledWrite {
  if (note === undefined) return settled;
  return { ...settled, fields: [...settled.fields, { label: AWS_CREDENTIAL_LABEL, value: note }] };
}
