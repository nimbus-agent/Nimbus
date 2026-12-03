// Phase 8 S5c: the `Cost (Infracost)` field of a settled Terraform apply plan, after S5b's `Cost
// context`. Appended to the `Prepared:` fields only: the plan text (whose hash is the audit's
// `diffSha256`, I54), the bound `values` and what is approved never change. Informational: every
// failure is a `not shown: <reason>` value, never a refused approval.

import type { IacCostEstimator } from "../config/iac-toml.ts";
import type { SettledWrite } from "../engine/bound-write-capabilities.ts";
import type { InfracostResult } from "./iac-infracost-parse.ts";

export const INFRACOST_LABEL = "Cost (Infracost)";

type ShowPlan = (args: {
  readonly workingDirectory: string;
  readonly planFile: string;
}) => Promise<unknown>;

/**
 * Wraps the gate's `showPlan` and keeps the `planJson` string of its last reply. The settler calls
 * `show` once per settle and verifies that reply's `planSha256` against the plan it hashed, so after
 * a successful settle this is exactly the verified JSON.
 */
export function capturePlanJson(show: ShowPlan): {
  readonly show: ShowPlan;
  planJson(): string | undefined;
} {
  let captured: string | undefined;
  return {
    show: async (args) => {
      const reply = await show(args);
      captured = undefined;
      if (reply !== null && typeof reply === "object" && Object.hasOwn(reply, "planJson")) {
        const v = (reply as Record<string, unknown>)["planJson"];
        if (typeof v === "string") captured = v;
      }
      return reply;
    },
    planJson: () => captured,
  };
}

/**
 * Infracost runs only for an owner-facing apply plan with a change, and only when the owner chose
 * it: `[iac] cost_estimator = "infracost"`, read on every call; never for the unattended drift
 * check (whose fields are discarded) or a refresh-only apply (it prices nothing).
 */
export function infracostWanted(
  rowToolId: string,
  driftCheck: boolean | undefined,
  settled: SettledWrite,
  host: { costEstimator?(): IacCostEstimator },
): boolean {
  if (driftCheck === true || rowToolId.endsWith("_refresh_only")) return false;
  if ((settled.plan?.changeCount ?? 0) <= 0) return false;
  return host.costEstimator?.() === "infracost";
}

function withField(settled: SettledWrite, value: string): SettledWrite {
  return { ...settled, fields: [...settled.fields, { label: INFRACOST_LABEL, value }] };
}

export async function withInfracostField(
  settled: SettledWrite,
  planJson: string | undefined,
  infracost: ((planJson: string) => Promise<InfracostResult>) | undefined,
): Promise<SettledWrite> {
  if (infracost === undefined) return settled;
  if (planJson === undefined) {
    return withField(settled, "not shown: the verified plan JSON was not available");
  }
  let result: InfracostResult;
  try {
    result = await infracost(planJson);
  } catch {
    return withField(settled, "not shown: Infracost could not run");
  }
  return withField(
    settled,
    result.kind === "estimate" ? result.text : `not shown: ${result.reason}`,
  );
}
