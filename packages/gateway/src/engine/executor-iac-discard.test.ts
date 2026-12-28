// packages/gateway/src/engine/executor-iac-discard.test.ts
// Phase 9.7 D2 (Task 4 remainder): the gateway-internal discard of a CloudFormation change set the
// owner did not go through with (I2's one stated exception, static rule D43). The REAL deploy row
// through the production table (a fake `boundWriteCapabilities` on the dispatcher); the properties:
//  - the discard runs only after a rejection (decline, confirm mismatch, timeout) or a throw before
//    the write was dispatched, NEVER after a dispatch (a dispatch error included);
//  - it has its own audit row (`not_required`, `discard: unused_changeset`) and its own egress row;
//  - it exists only for a scope that holds a settled change set, for exactly that stack and id;
//  - a failing discard changes nothing in the result; the public `gate()` still prompts for it.
import { describe, expect, test } from "bun:test";
import { IAC_DISCARD } from "../connectors/connector-writes/iac-limits.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import type { ConnectorWriteRow } from "../connectors/connector-writes/types.ts";
import {
  ARN,
  CFN_DEPLOY,
  DISCARD_KEY,
  discardsOf,
  harness,
  rejected,
  TF_APPLY,
} from "./testing/executor-iac-discard.test-helpers.ts";
import type { PlannedAction } from "./types.ts";

describe("the discard of an unused change set runs after a rejection (D2, D43)", () => {
  for (const consent of ["decline", "mismatch", "disconnects"] as const) {
    test(`${consent}: the change set this run settled is discarded, once, exactly`, async () => {
      const h = harness({ consent });
      rejected(await h.exec.execute(CFN_DEPLOY));
      const discards = discardsOf(h.dispatched);
      expect(discards).toHaveLength(1);
      expect(discards[0]).toEqual({
        type: IAC_DISCARD.actionType,
        payload: { mcpToolId: DISCARD_KEY, input: { stackName: "prod-stack", changeSetId: ARN } },
      });
      // No write was dispatched, and the owner was asked once (for the deploy), never for the discard.
      expect(h.dispatched.some((a) => a.type === "iac.cloudformation.deploy")).toBe(false);
      expect(h.confirmed).toHaveLength(1);
    });
  }

  test("a timeout (the approval throws) discards, and the error still reaches the caller", async () => {
    const h = harness({ consent: "throws" });
    await expect(h.exec.execute(CFN_DEPLOY)).rejects.toThrow("approval timed out");
    expect(discardsOf(h.dispatched)).toHaveLength(1);
  });

  test("the discard has its own audit row (not_required, discard: unused_changeset) and egress row, in order", async () => {
    const h = harness({ consent: "decline" });
    await h.exec.execute(CFN_DEPLOY);
    const audit = h.audits.filter((a) => a.actionType === IAC_DISCARD.actionType);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.hitlStatus).toBe("not_required");
    expect(JSON.parse(audit[0]?.actionJson ?? "{}")).toMatchObject({ discard: "unused_changeset" });
    const ledger = h.egress.filter((e) => e.method === IAC_DISCARD.actionType);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.resultStatus).toBe("authorized");
    // The ledger row is appended BEFORE the dispatch (I29), the audit row before both.
    const at = (s: string): number => h.log.indexOf(s);
    expect(at(`audit:${IAC_DISCARD.actionType}:not_required`)).toBeGreaterThan(-1);
    expect(at(`egress:${IAC_DISCARD.actionType}`)).toBeLessThan(
      at(`dispatch:${IAC_DISCARD.actionType}`),
    );
    // The settled plan's cleanup ran before the discard, and the lock was freed last.
    expect(at("cleanup")).toBeLessThan(at(`audit:${IAC_DISCARD.actionType}:not_required`));
    expect(h.log.at(-1)).toBe("release");
  });

  test("a failed ledger append aborts the discard (fail closed), and the result stands", async () => {
    const h = harness({ consent: "decline", egressThrowsOnDiscard: true });
    rejected(await h.exec.execute(CFN_DEPLOY));
    expect(discardsOf(h.dispatched)).toEqual([]);
  });

  test("a discard that throws something that is not an Error is logged the same way", async () => {
    const h = harness({ consent: "decline", discardThrows: "non-error" });
    expect((await h.exec.execute(CFN_DEPLOY)).status).toBe("rejected");
    expect(h.log.at(-1)).toBe("release");
  });

  test("a discard that fails changes nothing: the rejection is the result and the lock is freed", async () => {
    const h = harness({ consent: "decline", discardThrows: true });
    const r = await h.exec.execute(CFN_DEPLOY);
    expect(r).toEqual({ status: "rejected", reason: "User declined consent gate." });
    expect(h.log.at(-1)).toBe("release");
  });
});

describe("the discard of an incident-linked deploy carries the parent's link (Phase 10 IC4)", () => {
  const LINK = Object.freeze({ id: "inc_0123456789abcdef", version: 2 });
  const HEAD = '{"incident":{"id":"inc_0123456789abcdef","version":2}';

  test("the discard's audit and egress rows start with the link, and it is no sub-step of the deploy", async () => {
    const h = harness({ consent: "decline" });
    rejected(await h.exec.execute({ ...CFN_DEPLOY, incident: LINK }));
    expect(discardsOf(h.dispatched)).toHaveLength(1);
    const audit = h.audits.filter((a) => a.actionType === IAC_DISCARD.actionType);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actionJson.startsWith(HEAD)).toBe(true);
    // A discard is a step of its own: unlike a before-state or prepare read it is not marked a sub-step.
    expect(audit[0]?.actionJson).not.toContain('"subStep"');
    expect(audit[0]?.actionJson).not.toContain("promptSha256");
    const ledger = h.egress.filter((e) => e.method === IAC_DISCARD.actionType);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.payloadSummary.startsWith('{"incident"')).toBe(true);
  });

  test("control: an unlinked deploy's discard row carries no link", async () => {
    const h = harness({ consent: "decline" });
    rejected(await h.exec.execute(CFN_DEPLOY));
    const audit = h.audits.filter((a) => a.actionType === IAC_DISCARD.actionType);
    expect(audit[0]?.actionJson.startsWith('{"incident"')).toBe(false);
  });
});

describe("the discard NEVER runs after a dispatch (D2, D43)", () => {
  test("approved and dispatched: no discard", async () => {
    const h = harness();
    const r = await h.exec.execute(CFN_DEPLOY);
    expect(r.status).toBe("ok");
    expect(discardsOf(h.dispatched)).toEqual([]);
  });

  test("a dispatch that throws is reported as is, with no discard (an executing change set must stay)", async () => {
    const h = harness({ writeThrows: true });
    await expect(h.exec.execute(CFN_DEPLOY)).rejects.toThrow("deploy exploded");
    expect(discardsOf(h.dispatched)).toEqual([]);
  });
});

describe("the discard exists only for a scope with a settled change set (D2, D43)", () => {
  test("a Terraform row has no change set: a declined apply discards nothing", async () => {
    const h = harness({ consent: "decline" });
    rejected(await h.exec.execute(TF_APPLY));
    expect(discardsOf(h.dispatched)).toEqual([]);
  });

  test("a deploy refused before its prepare (no capability) discards nothing", async () => {
    const h = harness({ noCaps: true });
    rejected(await h.exec.execute(CFN_DEPLOY));
    expect(discardsOf(h.dispatched)).toEqual([]);
  });

  test("a settle that fails leaves no id the gateway holds, so nothing is discarded", async () => {
    const h = harness({ settleThrows: true });
    rejected(await h.exec.execute(CFN_DEPLOY));
    expect(discardsOf(h.dispatched)).toEqual([]);
  });

  test("a settle that bound no changeSetId (a different binding) discards nothing", async () => {
    const h = harness({ consent: "decline", settleValues: { changeSetId: "" } });
    rejected(await h.exec.execute(CFN_DEPLOY));
    expect(discardsOf(h.dispatched)).toEqual([]);
  });

  test("an input with no stack name discards nothing", async () => {
    const rows = CONNECTOR_WRITE_ROWS.filter((r) => r.actionType === "iac.cloudformation.deploy");
    const h = harness({ consent: "decline", table: rows });
    // A non-string stackName never reaches here through the real row (its input check refuses it
    // first); the gate must still not build a discard from it.
    const bad: PlannedAction = {
      type: "iac.cloudformation.deploy",
      payload: { mcpToolId: "iac_iac_cloudformation_deploy", input: { templateBody: "x" } },
    };
    rejected(await h.exec.execute(bad));
    expect(discardsOf(h.dispatched)).toEqual([]);
  });

  test("a gate that refuses the discard (no dispatch) leaves the result alone", async () => {
    const real = CONNECTOR_WRITE_ROWS.filter((r) => r.actionType === "iac.cloudformation.deploy");
    const discardRow = CONNECTOR_WRITE_ROWS.find((r) => r.actionType === IAC_DISCARD.actionType);
    expect(discardRow).toBeDefined();
    const refusing = { ...(discardRow as ConnectorWriteRow), refuse: "refused for the test" };
    const h = harness({ consent: "decline", table: [...real, refusing] });
    rejected(await h.exec.execute(CFN_DEPLOY));
    expect(discardsOf(h.dispatched)).toEqual([]);
  });
});
