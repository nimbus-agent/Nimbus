import { describe, expect, test } from "bun:test";

import { renderPlanPreview } from "./iac-plan-preview.ts";

const SHA = "a".repeat(64);
type Obj = Record<string, unknown>;

function change(address: string, actions: readonly string[], type: string): Obj {
  return {
    address,
    mode: "managed",
    type,
    name: "x",
    provider_name: "registry.terraform.io/hashicorp/aws",
    change: {
      actions,
      before: null,
      after: null,
      after_unknown: {},
      before_sensitive: false,
      after_sensitive: {},
    },
  };
}

function plan(resourceChanges: Obj[]): Obj {
  return {
    format_version: "1.2",
    terraform_version: "1.9.5",
    planned_values: {},
    resource_changes: resourceChanges,
    applyable: true,
    complete: true,
    errored: false,
  };
}

const MIXED = plan([
  change("aws_instance.web", ["create"], "aws_instance"),
  change("aws_db_instance.db", ["delete", "create"], "aws_db_instance"),
  change("random_id.r", ["delete"], "random_id"),
  change("aws_s3_bucket.b", ["update"], "aws_s3_bucket"),
  change("data.aws_ami.a", ["read"], "aws_ami"),
  change("aws_iam_role.same", ["no-op"], "aws_iam_role"),
]);

function ok(p: Obj) {
  const r = renderPlanPreview(p, SHA);
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r.preview;
}

describe("PlanPreview.resources (Phase 8 S5b)", () => {
  test("lists the non-no-op, non-read resource changes in plan order", () => {
    expect(ok(MIXED).resources).toEqual([
      {
        type: "aws_instance",
        providerName: "registry.terraform.io/hashicorp/aws",
        action: "create",
      },
      {
        type: "aws_db_instance",
        providerName: "registry.terraform.io/hashicorp/aws",
        action: "replace",
      },
      { type: "random_id", providerName: "registry.terraform.io/hashicorp/aws", action: "delete" },
      {
        type: "aws_s3_bucket",
        providerName: "registry.terraform.io/hashicorp/aws",
        action: "update",
      },
    ]);
  });

  test("a plan with only no-ops and reads lists none", () => {
    expect(
      ok(plan([change("data.aws_ami.a", ["read"], "aws_ami"), change("x.y", ["no-op"], "x")]))
        .resources,
    ).toEqual([]);
  });

  test("the rendered text and its hash are unchanged (I54)", () => {
    // Pinned from the renderer before `resources` existed.
    expect(ok(MIXED).sha256).toBe(
      "dccf0d96a89fc3eb3b74a75eac8a5dfa21d5f2fef53dd51512fbab8acab88b13",
    );
  });
});
