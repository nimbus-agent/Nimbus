import { describe, expect, test } from "bun:test";
import { PREPARE_REFUSALS } from "./prepare-step.ts";
import {
  ARN,
  CFN_DEPLOY,
  harness,
  inputOf,
  rejectedWith,
  TEMPLATE_50K,
  WD,
  writesOf,
} from "./testing/executor-iac-rows.test-helpers.ts";
import type { ActionResult, PlannedAction } from "./types.ts";

const PULUMI: PlannedAction = {
  type: "iac.pulumi.up",
  payload: { mcpToolId: "iac_iac_pulumi_up", input: { workingDirectory: WD } },
};

describe("CloudFormation deploy through the production table (D2, I54)", () => {
  test("prepare, then the write with the GATEWAY's change set id; the template is sent as the caller wrote it", async () => {
    const h = harness();
    const r = await h.exec.execute(CFN_DEPLOY);
    expect(r.status).toBe("ok");
    expect(h.dispatched.map((a) => String(a.payload?.["mcpToolId"]))).toEqual([
      "iac_iac_cloudformation_changeset_create",
      "iac_iac_cloudformation_deploy",
    ]);
    expect(inputOf(h.dispatched[0])).toEqual({
      stackName: "prod-stack",
      templateBody: TEMPLATE_50K,
      capabilities: ["CAPABILITY_IAM"],
    });
    expect(inputOf(writesOf(h)[0])).toEqual({
      stackName: "prod-stack",
      templateBody: TEMPLATE_50K,
      capabilities: ["CAPABILITY_IAM"],
      changeSetId: ARN,
    });
    expect(h.confirmed[0]?.confirmText).toBe("iac/deploy prod-stack");
    // The connector's own changeSetId claim never reaches the write.
    expect(JSON.stringify(writesOf(h))).not.toContain("arn:forged");
  });

  test("the audit rows and the egress ledger hold the template's size and hash, never its text", async () => {
    const h = harness();
    await h.exec.execute(CFN_DEPLOY);
    const sha = (await import("node:crypto"))
      .createHash("sha256")
      .update(TEMPLATE_50K)
      .digest("hex");
    expect(h.audits.map((a) => a.actionType)).toEqual([
      "iac.write.prepare",
      "iac.cloudformation.deploy",
    ]);
    for (const a of h.audits) {
      expect(a.actionJson).not.toContain("xxxxxxxxxx");
      expect(a.actionJson).toContain("templateBytes");
    }
    expect(h.audits[0]?.actionJson).toContain(sha);
    for (const e of h.egress) {
      expect(JSON.stringify(e)).not.toContain("xxxxxxxxxx");
    }
    // The prompt itself shows the template in full (the owner approves what is sent).
    expect(h.prompts[0]).toContain("xxxxxxxxxx");
  });

  test("a template over the cap, a duplicate capability and a bad stack name are refused before any child", async () => {
    const bad = [
      { stackName: "s", templateBody: "x".repeat(51_201) },
      {
        stackName: "s",
        templateBody: "Resources: {}",
        capabilities: ["CAPABILITY_IAM", "CAPABILITY_IAM"],
      },
      { stackName: "1bad name", templateBody: "Resources: {}" },
    ];
    for (const input of bad) {
      const h = harness();
      const r = await h.exec.execute({
        type: "iac.cloudformation.deploy",
        payload: { mcpToolId: "iac_iac_cloudformation_deploy", input },
      });
      expect(r.status).toBe("rejected");
      expect(h.dispatched).toEqual([]);
    }
  });

  test("a caller-supplied changeSetId is refused before any read", async () => {
    const h = harness();
    rejectedWith(
      await h.exec.execute({
        type: "iac.cloudformation.deploy",
        payload: {
          mcpToolId: "iac_iac_cloudformation_deploy",
          input: { stackName: "s", templateBody: "Resources: {}", changeSetId: ARN },
        },
      }),
      PREPARE_REFUSALS.callerBound,
    );
    expect(h.dispatched).toEqual([]);
  });
});

describe("the Pulumi apply is refused on every door before any prompt (D2)", () => {
  const REASON = "iac.pulumi.up: refused (saved update plans are experimental, OR-W34-2)";

  test("execute: refused, audited rejected, ledgered blocked, nothing read, shown or dispatched", async () => {
    for (const action of [PULUMI, { ...PULUMI, origin: "model" } as PlannedAction]) {
      const h = harness();
      rejectedWith(await h.exec.execute(action), REASON);
      expect(h.dispatched).toEqual([]);
      expect(h.prompts).toEqual([]);
      expect(h.audits.map((a) => `${a.actionType}:${a.hitlStatus}`)).toEqual([
        "iac.pulumi.up:rejected",
      ]);
      expect(h.egress.map((e) => e.resultStatus)).toEqual(["blocked"]);
    }
  });

  test("the public gate() and a flat payload are refused the same way", async () => {
    const h = harness();
    rejectedWith((await h.exec.gate(PULUMI)) as ActionResult, REASON);
    rejectedWith(
      await h.exec.execute({ type: "iac.pulumi.up", payload: { workingDirectory: WD } }),
      REASON,
    );
    // Found by TYPE: a payload naming another tool does not lift it.
    rejectedWith(
      await h.exec.execute({
        type: "iac.pulumi.up",
        payload: { mcpToolId: "iac_iac_terraform_plan", input: { workingDirectory: WD } },
      }),
      REASON,
    );
    expect(h.dispatched).toEqual([]);
  });

  test("a type that merely resembles it is not refused by the row", async () => {
    const h = harness();
    const r = await h.exec.execute({
      type: "iac.terraform.apply",
      payload: { mcpToolId: "iac_iac_terraform_apply", input: { workingDirectory: WD } },
    });
    expect(r.status).toBe("ok");
  });
});
