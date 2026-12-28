import { afterEach, describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { CONFIRM_UNSUPPORTED_REASON, NO_POLICY_OVERLAY, ToolExecutor } from "../engine/executor.ts";
import type { PlannedAction } from "../engine/types.ts";
import { setGuardContext } from "../guard/guard-context.ts";
import { bindGuardMailDb } from "../guard/mail-escalation.ts";

// I67 (customer-data guard, slice 4): a mail that sends customer data to someone else, or that the guard could not
// check, is answered by the local owner's typed text only. This file pins the call sites in the approval path and the
// fail-closed case; the matching is pinned in `guard/mail-escalation.test.ts` and each exclusion, with a delegate that
// could have typed the text and standing rules that would have matched, in `engine/executor.guard-mail.test.ts`.

afterEach(() => {
  setGuardContext(undefined);
  bindGuardMailDb(undefined);
});

/** The method of `src` that `signature` opens, up to the next line that closes a class member. */
function methodOf(src: string, signature: string): string {
  const at = src.indexOf(signature);
  if (at === -1) throw new Error(`not found: ${signature}`);
  return src.slice(at, src.indexOf("\n  }\n", at));
}

describe("I67 - customer data in a mail to someone else needs the owner's typed approval", () => {
  test("the approval path checks every action before its confirm phase, and no rule or delegate may answer", async () => {
    const src = stripComments(await read("packages/gateway/src/engine/executor.ts"));
    expect(src.match(/checkGuardMail\(/g)).toHaveLength(1);
    const resolve = methodOf(src, "async resolveHitlApproval(");
    const checked = resolve.indexOf("const guardMail = checkGuardMail(action);");
    const confirm = resolve.indexOf(
      "withGuardMailConfirm(this.renderConfirmPhase(action), guardMail)",
    );
    const approve = resolve.indexOf(
      "this.approvalPhase(action, preview, confirm, record, guardMail)",
    );
    expect(checked).toBeGreaterThan(-1);
    expect(confirm).toBeGreaterThan(checked);
    expect(approve).toBeGreaterThan(confirm);
    const approval = methodOf(src, "async approvalPhase(");
    expect(approval).toMatch(/this\.standingRules === undefined \|\| guardMail\.escalate\s*\?/);
    expect(approval).toMatch(/const delegated = guardMail\.escalate\s*\? "fallback"\s*:/);
  });

  test("a mail the guard cannot check is refused where the text cannot be typed", async () => {
    // A guard with no index bound: nothing can be looked up.
    setGuardContext({
      salt: new Uint8Array(32).fill(7),
      own: { domains: new Set(), addresses: new Set() },
    });
    bindGuardMailDb(undefined);
    const sent: PlannedAction[] = [];
    const exec = new ToolExecutor(
      { requestApproval: async () => ({ approved: true, answerSource: "human" }) },
      { recordAudit: () => undefined },
      {
        dispatch: async (a) => {
          sent.push(a);
          return { ok: true };
        },
      },
      undefined,
      NULL_EGRESS_SINK,
      NO_POLICY_OVERLAY,
    );
    const out = await exec.execute({
      type: "email.send",
      payload: { to: "sam@acme.io", body: "see you at noon" },
    });
    expect(out).toMatchObject({ status: "rejected", reason: CONFIRM_UNSUPPORTED_REASON });
    expect(sent).toEqual([]);
  });
});
