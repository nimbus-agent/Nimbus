import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { IAC_DISCARD } from "../connectors/connector-writes/iac-limits.ts";
import { PREPARE_REFUSALS } from "./prepare-step.ts";
import {
  ARN,
  CFN_DEPLOY,
  DISCARD_KEY,
  discardsOf,
  harness,
  rejected,
  TF_APPLY,
} from "./testing/executor-iac-discard.test-helpers.ts";
import type { ActionResult, PlannedAction } from "./types.ts";

const DISCARD: PlannedAction = {
  type: IAC_DISCARD.actionType,
  payload: { mcpToolId: DISCARD_KEY, input: { stackName: "prod-stack", changeSetId: ARN } },
};

describe("the discard scope is a closed door (D43)", () => {
  /** The private gate with a discard scope: the only way a test can build one. */
  const gateAs = (
    h: ReturnType<typeof harness>,
    action: PlannedAction,
    target = { stackName: "prod-stack", changeSetId: ARN },
  ): Promise<ActionResult | "proceed"> =>
    h.exec["gateWithin"](structuredClone(action), undefined, { bind: false, discardStep: target });

  test("the exact discard of the scope's own change set proceeds with no prompt", async () => {
    const h = harness();
    expect(await gateAs(h, DISCARD)).toBe("proceed");
    expect(h.confirmed).toEqual([]);
  });

  test("another change set, another stack, another type, another tool or an extra key is refused, never prompted", async () => {
    const h = harness();
    const variants: PlannedAction[] = [
      {
        ...DISCARD,
        payload: {
          mcpToolId: DISCARD_KEY,
          input: { stackName: "prod-stack", changeSetId: `${ARN}x` },
        },
      },
      {
        ...DISCARD,
        payload: { mcpToolId: DISCARD_KEY, input: { stackName: "other", changeSetId: ARN } },
      },
      // Another HITL type that is not a bound row (a bound one is refused earlier, by the bind rule).
      {
        type: "kubernetes.pod.delete",
        payload: {
          mcpToolId: "k8s_pod_delete",
          input: { stackName: "prod-stack", changeSetId: ARN },
        },
      },
      {
        ...DISCARD,
        payload: {
          mcpToolId: "iac_iac_terraform_apply",
          input: { stackName: "prod-stack", changeSetId: ARN },
        },
      },
      {
        ...DISCARD,
        // A tool that is no connector write at all (a read): the pairing check passes it on.
        payload: {
          mcpToolId: "iac_iac_cloudformation_stack_get",
          input: { stackName: "prod-stack", changeSetId: ARN },
        },
      },
      {
        ...DISCARD,
        payload: {
          mcpToolId: DISCARD_KEY,
          input: { stackName: "prod-stack", changeSetId: ARN, extra: "x" },
        },
      },
      {
        ...DISCARD,
        payload: {
          mcpToolId: DISCARD_KEY,
          input: { stackName: "prod-stack", changeSetId: ARN },
          more: 1,
        },
      },
      {
        ...DISCARD,
        payload: { mcpToolId: DISCARD_KEY, stackName: "prod-stack", changeSetId: ARN },
      },
      { type: IAC_DISCARD.actionType },
      { ...DISCARD, payload: { mcpToolId: DISCARD_KEY, input: "prod-stack" } },
      { ...DISCARD, payload: { mcpToolId: DISCARD_KEY, input: null } },
    ];
    for (const v of variants) {
      const r = await gateAs(h, v);
      expect(r).not.toBe("proceed");
    }
    expect(h.confirmed).toEqual([]);
  });

  test("the public gate() still prompts for the discard type, and a denial rejects it", async () => {
    const h = harness({ consent: "decline" });
    const r = await h.exec.gate(structuredClone(DISCARD));
    expect(r).toEqual({ status: "rejected", reason: "User declined consent gate." });
    expect(h.confirmed).toHaveLength(1);
    expect(h.confirmed[0]?.confirmText).toBe("iac/discard prod-stack");
  });

  test("execute() of a caller's discard action prompts too; only the gateway's own step skips it", async () => {
    const h = harness({ consent: "typed" });
    const r = await h.exec.execute(structuredClone(DISCARD));
    expect(r.status).toBe("ok");
    expect(h.confirmed).toHaveLength(1);
  });
});

describe("a change set the prepare child made but the gate then refused (D2 review, D43)", () => {
  const TEMPLATE =
    (CFN_DEPLOY.payload?.["input"] as { templateBody?: string } | undefined)?.templateBody ?? "";
  const SHA = createHash("sha256").update(TEMPLATE, "utf8").digest("hex");
  const NAME = `nimbus-${SHA}-0123456789ab`;
  const GOOD_ARN = `arn:aws:cloudformation:eu-west-1:123456789012:changeSet/${NAME}/00000000-0000-0000-0000-000000000000`;
  const reply = (over: Record<string, unknown> = {}) => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          stackName: "prod-stack",
          changeSetName: NAME,
          changeSetId: GOOD_ARN,
          ...over,
        }),
      },
    ],
  });
  const refusedAfterCreate = (over: Record<string, unknown> = {}) =>
    harness({
      prepareReply: () => reply(over),
      settleRefuses: PREPARE_REFUSALS.diffTooLarge,
    });

  test("settle refuses (too large to show) after a valid reply: the change set is discarded, exactly", async () => {
    const h = refusedAfterCreate();
    rejected(await h.exec.execute(CFN_DEPLOY));
    const discards = discardsOf(h.dispatched);
    expect(discards).toHaveLength(1);
    expect(discards[0]).toEqual({
      type: IAC_DISCARD.actionType,
      payload: {
        mcpToolId: DISCARD_KEY,
        input: { stackName: "prod-stack", changeSetId: GOOD_ARN },
      },
    });
    // The owner was never asked, and the write never went out.
    expect(h.confirmed).toEqual([]);
    expect(h.dispatched.some((a) => a.type === "iac.cloudformation.deploy")).toBe(false);
    expect(h.log.at(-1)).toBe("release");
  });

  test.each([
    ["another stack", { stackName: "other-stack" }],
    [
      "a name that does not carry this template's hash",
      { changeSetName: `nimbus-${"0".repeat(64)}-0123456789ab` },
    ],
    [
      "an ARN whose name segment differs",
      { changeSetId: GOOD_ARN.replace(NAME, `nimbus-${SHA}-ffffffffffff`) },
    ],
    ["an ARN that is not a change set ARN", { changeSetId: "arn:aws:s3:::bucket" }],
    ["no change set id", { changeSetId: undefined }],
  ])(
    "a reply with %s names no target: nothing is discarded (the gateway does not guess)",
    async (_n, over) => {
      const h = refusedAfterCreate(over);
      rejected(await h.exec.execute(CFN_DEPLOY));
      expect(discardsOf(h.dispatched)).toEqual([]);
    },
  );

  test("a reply that is too large is refused and its change set discarded too", async () => {
    const h = harness({ prepareReply: () => reply({ padding: "x".repeat(300_000) }) });
    rejected(await h.exec.execute(CFN_DEPLOY));
    expect(discardsOf(h.dispatched)).toHaveLength(1);
  });

  test("a prepare child that failed (no reply) discards nothing and says where to look", async () => {
    const h = harness({
      prepareReply: () => {
        throw new Error("child died");
      },
    });
    rejected(await h.exec.execute(CFN_DEPLOY));
    expect(discardsOf(h.dispatched)).toEqual([]);
  });

  test("a refusal that cannot follow a created change set is silent", async () => {
    const h = harness({ settleRefuses: PREPARE_REFUSALS.unbound, prepareReply: () => ({}) });
    rejected(await h.exec.execute(CFN_DEPLOY));
    expect(discardsOf(h.dispatched)).toEqual([]);
  });

  test("a Terraform row has no change set to discard whatever its prepare says", async () => {
    const h = harness({
      settleRefuses: PREPARE_REFUSALS.diffTooLarge,
      prepareReply: () => reply(),
    });
    await h.exec.execute(TF_APPLY);
    expect(discardsOf(h.dispatched)).toEqual([]);
  });
});
