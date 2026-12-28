import { type PlanPreview, renderPlanPreview } from "../iac-plan-preview.ts";

export const SHA = "a".repeat(64);

export type Obj = Record<string, unknown>;

export function change(
  address: string,
  actions: readonly string[],
  extra: {
    before?: unknown;
    after?: unknown;
    after_unknown?: unknown;
    before_sensitive?: unknown;
    after_sensitive?: unknown;
    action_reason?: string;
    type?: string;
    provider_name?: string;
    mode?: string;
  } = {},
): Obj {
  const out: Obj = {
    address,
    mode: extra.mode ?? "managed",
    type: extra.type ?? "aws_s3_bucket",
    name: "x",
    provider_name: extra.provider_name ?? "registry.terraform.io/hashicorp/aws",
    change: {
      actions,
      before: extra.before ?? null,
      after: extra.after ?? null,
      after_unknown: extra.after_unknown ?? {},
      before_sensitive: extra.before_sensitive ?? false,
      after_sensitive: extra.after_sensitive ?? {},
    },
  };
  if (extra.action_reason !== undefined) out["action_reason"] = extra.action_reason;
  return out;
}

export function plan(resourceChanges: Obj[], over: Obj = {}): Obj {
  return {
    format_version: "1.2",
    terraform_version: "1.9.5",
    planned_values: {},
    resource_changes: resourceChanges,
    applyable: true,
    complete: true,
    errored: false,
    ...over,
  };
}

export function render(p: unknown, limits?: Parameters<typeof renderPlanPreview>[2]): PlanPreview {
  const out = renderPlanPreview(p, SHA, limits);
  if (!out.ok) throw new Error(`refused: ${out.reason}`);
  return out.preview;
}

export function reason(p: unknown, limits?: Parameters<typeof renderPlanPreview>[2]): string {
  const out = renderPlanPreview(p, SHA, limits);
  if (out.ok) throw new Error("expected a refusal");
  return out.reason;
}
