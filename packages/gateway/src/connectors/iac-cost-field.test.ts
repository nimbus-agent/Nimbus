import { describe, expect, test } from "bun:test";

import type { SettledWrite } from "../engine/bound-write-capabilities.ts";
import type { PlanResource } from "./connector-writes/iac-plan-preview.ts";
import { withAwsCredentialField, withCostField } from "./iac-cost-field.ts";

const RES: PlanResource[] = [
  { type: "aws_instance", providerName: "registry.terraform.io/hashicorp/aws", action: "create" },
];

function settled(resources?: PlanResource[]): SettledWrite {
  return {
    values: { plan: "p" },
    fields: [{ label: "Plan SHA-256", value: "abc" }],
    plan: {
      lines: ["Deletes: 0"],
      text: "Deletes: 0",
      bytes: 10,
      sha256: "f".repeat(64),
      ...(resources === undefined ? {} : { resources }),
    },
    cleanup: async () => {},
  };
}

describe("withCostField", () => {
  test("appends the Cost context field and strips the resource list", () => {
    const out = withCostField(settled(RES), () => "EC2 (1 created): no history");
    expect(out.fields.at(-1)).toEqual({
      label: "Cost context",
      value: "EC2 (1 created): no history",
    });
    expect(out.plan?.resources).toBeUndefined();
    expect(out.plan?.text).toBe("Deletes: 0");
    expect(out.plan?.sha256).toBe("f".repeat(64));
  });

  test("a reader that throws leaves the approval without the field", () => {
    const out = withCostField(settled(RES), () => {
      throw new Error("database is locked");
    });
    expect(out.fields.map((f) => f.label)).toEqual(["Plan SHA-256"]);
    expect(out.plan?.resources).toBeUndefined();
  });

  test("no reader or no resources: fields unchanged, resources stripped", () => {
    expect(withCostField(settled(RES), undefined).fields).toHaveLength(1);
    expect(withCostField(settled(RES), undefined).plan?.resources).toBeUndefined();
    let called = false;
    const out = withCostField(settled([]), () => {
      called = true;
      return "x";
    });
    expect(called).toBe(false);
    expect(out.fields).toHaveLength(1);
  });

  test("a reader that answers undefined adds nothing", () => {
    expect(withCostField(settled(RES), () => undefined).fields).toHaveLength(1);
  });

  test("cleanup is the original one", () => {
    const s = settled(RES);
    expect(withCostField(s, () => "x").cleanup).toBe(s.cleanup);
  });
});

describe("withAwsCredentialField", () => {
  test("names the role after the fields already there; without a role nothing changes", () => {
    const s = settled(RES);
    const out = withAwsCredentialField(s, "temporary, from role arn:aws:iam::123456789012:role/x");
    expect(out.fields.slice(0, -1)).toEqual([...s.fields]);
    expect(out.fields.at(-1)).toEqual({
      label: "AWS credential",
      value: "temporary, from role arn:aws:iam::123456789012:role/x",
    });
    expect(out.cleanup).toBe(s.cleanup);
    expect(withAwsCredentialField(s, undefined)).toBe(s);
  });
});
