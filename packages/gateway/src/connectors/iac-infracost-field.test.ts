import { describe, expect, test } from "bun:test";
import type { SettledWrite } from "../engine/bound-write-capabilities.ts";
import type { PreviewPlan } from "./connector-writes/preview.ts";
import {
  capturePlanJson,
  INFRACOST_LABEL,
  infracostWanted,
  withInfracostField,
} from "./iac-infracost-field.ts";
import type { InfracostResult } from "./iac-infracost-parse.ts";

const PLAN: PreviewPlan = {
  text: "Plan: 1 to add",
  changeCount: 1,
} as unknown as PreviewPlan;

function settled(changeCount = 1): SettledWrite {
  return {
    values: { planFile: "/x/plan.tfplan", planSha256: "a".repeat(64) },
    fields: [
      { label: "Plan", value: "1 change" },
      { label: "Cost context", value: "EC2: no history" },
    ],
    plan: { ...PLAN, changeCount } as PreviewPlan,
    cleanup: async () => undefined,
  };
}

const estimate = async (): Promise<InfracostResult> => ({
  kind: "estimate",
  text: "monthly $12.00",
});

describe("infracostWanted (Phase 8 S5c)", () => {
  const host = (e: "history" | "infracost" | undefined) =>
    e === undefined ? {} : { costEstimator: () => e };

  test("only with infracost, not a drift check, not refresh-only, with a change", () => {
    expect(infracostWanted("iac_terraform_apply", false, settled(), host("infracost"))).toBe(true);
    expect(infracostWanted("iac_terraform_apply", false, settled(), host("history"))).toBe(false);
    expect(infracostWanted("iac_terraform_apply", false, settled(), host(undefined))).toBe(false);
    expect(infracostWanted("iac_terraform_apply", true, settled(), host("infracost"))).toBe(false);
    expect(
      infracostWanted("iac_terraform_apply_refresh_only", false, settled(), host("infracost")),
    ).toBe(false);
    expect(infracostWanted("iac_terraform_apply", false, settled(0), host("infracost"))).toBe(
      false,
    );
  });

  test("the estimator is read on every call", () => {
    let e: "history" | "infracost" = "history";
    const h = { costEstimator: () => e };
    expect(infracostWanted("iac_terraform_apply", false, settled(), h)).toBe(false);
    e = "infracost";
    expect(infracostWanted("iac_terraform_apply", false, settled(), h)).toBe(true);
  });
});

describe("capturePlanJson", () => {
  test("keeps the planJson of the last successful reply, own property only", async () => {
    const replies: unknown[] = [{ planSha256: "x", planJson: '{"a":1}' }];
    const c = capturePlanJson(async () => replies.shift());
    expect(c.planJson()).toBeUndefined();
    await c.show({ workingDirectory: "/w", planFile: "/p" });
    expect(c.planJson()).toBe('{"a":1}');
    const inherited = Object.create({ planJson: "{}" }) as object;
    const c2 = capturePlanJson(async () => inherited);
    await c2.show({ workingDirectory: "/w", planFile: "/p" });
    expect(c2.planJson()).toBeUndefined();
  });

  test("returns the reply unchanged", async () => {
    const reply = { planSha256: "x", planJson: "{}" };
    const c = capturePlanJson(async () => reply);
    expect(await c.show({ workingDirectory: "/w", planFile: "/p" })).toBe(reply);
  });
});

describe("withInfracostField", () => {
  test("appends the field after Cost context; values, plan and fields before are unchanged", async () => {
    const s = settled();
    const out = await withInfracostField(s, "{}", estimate);
    expect(out.fields.map((f) => f.label)).toEqual(["Plan", "Cost context", INFRACOST_LABEL]);
    expect(out.fields[2]?.value).toBe("monthly $12.00");
    expect(out.values).toBe(s.values);
    expect(out.plan).toBe(s.plan);
    expect(out.cleanup).toBe(s.cleanup);
  });

  test("a reason is shown as not shown, and a throw becomes a reason", async () => {
    const reason = await withInfracostField(settled(), "{}", async () => ({
      kind: "unavailable",
      reason: "no Infracost API key (nimbus vault set infracost.api_key)",
    }));
    expect(reason.fields[2]?.value).toBe(
      "not shown: no Infracost API key (nimbus vault set infracost.api_key)",
    );
    const threw = await withInfracostField(settled(), "{}", async () => {
      throw new Error("secret detail");
    });
    expect(threw.fields[2]?.value).toBe("not shown: Infracost could not run");
  });

  test("no captured plan JSON is a reason; no runner leaves the write unchanged", async () => {
    const s = settled();
    const none = await withInfracostField(s, undefined, estimate);
    expect(none.fields[2]?.value).toBe("not shown: the verified plan JSON was not available");
    expect(await withInfracostField(s, "{}", undefined)).toBe(s);
  });
});
