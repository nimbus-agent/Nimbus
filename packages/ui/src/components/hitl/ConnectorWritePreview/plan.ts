/** The gateway's rendered plan of a plan-bound IaC or Kubernetes write (D2, D3a, I54). */

import { asRecord } from "../payload-read.ts";

// ---- The gateway's rendered plan of a plan-bound IaC write (D2, I54) ---------------------------------

interface PlanViewModel {
  /** The plan exactly as the gateway rendered it; its last line is the one footer. */
  readonly lines: readonly string[];
  readonly sha256: string | undefined;
}

/** The footer the gateway's renderers end a plan (Terraform) or a change set (CloudFormation) with. */
const PLAN_FOOTERS: readonly string[] = ["End of plan:", "End of change set:"];
const SHA256_HEX = /^[0-9a-f]{64}$/;

function optionalCount(v: unknown): boolean {
  return v === undefined || (typeof v === "number" && Number.isInteger(v) && v >= 0);
}

/**
 * `undefined` unless `raw` is a plan exactly as the gateway builds it: a non-empty list of strings
 * whose LAST line is the renderer's footer (so a cut plan is never taken for a whole one), a
 * 64-character lower-case hex SHA-256, and numeric counts wherever the type has them. A plan that
 * misses any of that is malformed and Approve stays disabled.
 */
export function readPlan(raw: unknown): PlanViewModel | undefined {
  const p = asRecord(raw);
  const lines = p["lines"];
  if (!Array.isArray(lines) || lines.length === 0) return undefined;
  if (!(lines as unknown[]).every((l) => typeof l === "string")) return undefined;
  const sha = p["sha256"];
  if (typeof sha !== "string" || !SHA256_HEX.test(sha)) return undefined;
  if (!optionalCount(p["changeCount"]) || !optionalCount(p["deleteCount"])) return undefined;
  if (!optionalCount(p["bytes"])) return undefined;
  const last = (lines as string[]).at(-1) as string;
  if (!PLAN_FOOTERS.some((footer) => last.startsWith(footer))) return undefined;
  return { lines: lines as string[], sha256: sha };
}

/**
 * The write types whose approval is bound to a plan or change set the gateway renders (D2, D3a). For
 * these a MISSING plan is as unapprovable as an unreadable one: the owner would be typing a
 * confirmation for a change the screen never showed.
 */
const PLAN_REQUIRED_ACTION_TYPES: ReadonlySet<string> = new Set([
  "iac.terraform.apply",
  "iac.terraform.destroy",
  "iac.cloudformation.deploy",
  // D3a: the Kubernetes apply is plan-bound too (the objects and the diff above the typed text).
  "kubernetes.manifest.apply",
]);

/** Is this a plan-bound write type (IaC or Kubernetes) (its approval must show a plan and carry a typed confirm)? */
export function isPlanBoundAction(actionType: string | undefined): boolean {
  return actionType !== undefined && PLAN_REQUIRED_ACTION_TYPES.has(actionType);
}

/**
 * Whether the details carry a `plan` the view cannot read, or (for a plan-bound write type) no
 * plan at all. The popup then keeps Approve disabled.
 */
export function isPlanMalformed(
  details: Record<string, unknown> | undefined,
  actionType?: string,
): boolean {
  const required = actionType !== undefined && PLAN_REQUIRED_ACTION_TYPES.has(actionType);
  if (details === undefined || !Object.hasOwn(details, "plan")) return required;
  return readPlan(details["plan"]) === undefined;
}
