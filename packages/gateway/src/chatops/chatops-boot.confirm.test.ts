import { describe, expect, test } from "bun:test";
import { listEgress } from "../egress/egress-verify.ts";
import { EgressAppendFailedError } from "../egress/model-egress.ts";
import {
  CHATOPS_CONFIRM_UNSUPPORTED_REPLY,
  CHATOPS_CONFIRM_USE_FORM_REPLY,
} from "./chatops-boot.ts";
import { getChatopsApprovalContext } from "./chatops-request-context.ts";
import {
  type Harness,
  type Post,
  SCIM,
  setupChatopsBootConfirmTests,
  until,
  WAVE4,
} from "./testing/chatops-boot.confirm.test-helpers.ts";

const fixture = setupChatopsBootConfirmTests();
const { harness } = fixture;

function mention(channel: string, user: string, text: string, ts: string): unknown {
  return {
    type: "events_api",
    envelope_id: `env-${ts}`,
    payload: { event: { type: "app_mention", channel, user, text, ts } },
  };
}

function click(user: string, actionId: string, requestId: string, env: string): unknown {
  return {
    type: "interactive",
    envelope_id: env,
    payload: {
      type: "block_actions",
      user: { id: user },
      trigger_id: `trig-${env}`,
      actions: [{ action_id: actionId, value: requestId }],
    },
  };
}

function submitFrame(user: string, requestId: string, typed: string, env: string): unknown {
  return {
    type: "interactive",
    envelope_id: env,
    payload: {
      type: "view_submission",
      user: { id: user },
      view: {
        callback_id: "nimbus_confirm",
        private_metadata: requestId,
        state: { values: { confirm: { typed: { type: "plain_text_input", value: typed } } } },
      },
    },
  };
}

/** The request id on the Slack card's first button. */
function requestIdOf(post: Post | undefined): string {
  const blocks = post?.blocks as { elements?: { value?: string }[] }[] | undefined;
  return blocks?.[1]?.elements?.[0]?.value ?? "";
}

function confirmTextOf(view: Record<string, unknown> | undefined): string {
  const blocks = view?.["blocks"] as { text?: { text: string } }[];
  const line = blocks[0]?.text?.text.split("\n")[1] ?? "";
  return line.replace("To approve, type exactly: ", "");
}

async function slackCard(h: Harness): Promise<{ requestId: string }> {
  h.socket.emit(mention("C0", "U_BOB", WAVE4, "w4"));
  await until(() => h.posts.some((p) => p.blocks !== undefined));
  const card = h.posts.find((p) => p.blocks !== undefined);
  return { requestId: requestIdOf(card) };
}

describe("ChatOps typed confirmation: Slack (Phase 9.7 D0c)", () => {
  test("Confirm opens a ledgered modal; the owner's exact text dispatches the write", async () => {
    const h = await harness();
    await h.boot.service.start();
    const { requestId } = await slackCard(h);
    const card = h.posts.find((p) => p.blocks !== undefined);
    expect(card?.channel).toBe("C0");
    expect(card?.text).toContain("in the form opened by Confirm.");
    expect(h.dispatched).toEqual([]);

    h.socket.emit(click("U_ALICE", "nimbus_confirm_open", requestId, "e1"));
    await until(() => h.opens.length === 1);
    expect(h.opens[0]?.trigger_id).toBe("trig-e1");
    expect(h.opens[0]?.view["private_metadata"]).toBe(requestId);
    // I29: one chatops.confirmModal row, hashed channel, view bytes.
    const modalRow = listEgress(fixture.db, { limit: 20 }).filter(
      (r) => r.method === "chatops.confirmModal",
    );
    expect(modalRow).toHaveLength(1);
    expect(modalRow[0]?.destination).toBe("slack");

    const confirmText = confirmTextOf(h.opens[0]?.view);
    expect(confirmText.length).toBeGreaterThan(0);
    h.socket.emit(submitFrame("U_ALICE", requestId, confirmText, "e2"));
    await until(() => h.dispatched.length === 1);
    expect(h.dispatched[0]?.type).toBe("github.pr.merge");
    const row = h.audits.find((a) => a.actionType === "github.pr.merge");
    expect(row?.hitlStatus).toBe("approved");
    expect(JSON.parse(row?.actionJson ?? "{}").confirm).toBe("matched");
    await h.boot.service.stop();
  });

  test("wrong text: denied, audited as mismatched, nothing dispatched", async () => {
    const h = await harness();
    await h.boot.service.start();
    const { requestId } = await slackCard(h);
    h.socket.emit(click("U_ALICE", "nimbus_confirm_open", requestId, "e1"));
    await until(() => h.opens.length === 1);
    const confirmText = confirmTextOf(h.opens[0]?.view);
    h.socket.emit(submitFrame("U_ALICE", requestId, `${confirmText} `, "e2"));
    await until(() => h.audits.some((a) => a.actionType === "github.pr.merge"));
    expect(h.dispatched).toEqual([]);
    const row = h.audits.find((a) => a.actionType === "github.pr.merge");
    expect(row?.hitlStatus).toBe("rejected");
    const json = JSON.parse(row?.actionJson ?? "{}");
    expect(json.confirm).toBe("mismatched");
    await h.boot.service.stop();
  });

  test("a submit with no string value reaches the executor as a mismatch", async () => {
    const h = await harness();
    await h.boot.service.start();
    const { requestId } = await slackCard(h);
    h.socket.emit({
      type: "interactive",
      envelope_id: "e9",
      payload: {
        type: "view_submission",
        user: { id: "U_ALICE" },
        view: {
          callback_id: "nimbus_confirm",
          private_metadata: requestId,
          state: { values: { confirm: { typed: { value: null } } } },
        },
      },
    });
    await until(() => h.audits.some((a) => a.actionType === "github.pr.merge"));
    expect(JSON.parse(h.audits[0]?.actionJson ?? "{}").confirm).toBe("mismatched");
    expect(h.dispatched).toEqual([]);
    await h.boot.service.stop();
  });

  test("anyone's Confirm opens the modal; a non-owner or unmapped submit and reject spend nothing; the owner then succeeds", async () => {
    const h = await harness();
    await h.boot.service.start();
    const { requestId } = await slackCard(h);

    h.socket.emit(click("U_BOB", "nimbus_confirm_open", requestId, "n1"));
    h.socket.emit(click("U_CAROL", "nimbus_confirm_open", requestId, "n2"));
    h.socket.emit(click("U_EVE", "nimbus_confirm_open", requestId, "n3")); // unmapped
    h.socket.emit(submitFrame("U_BOB", requestId, "anything", "n4"));
    h.socket.emit(click("U_BOB", "nimbus_confirm_reject", requestId, "n5"));
    h.socket.emit(submitFrame("U_EVE", requestId, "anything", "n6")); // unmapped
    await until(() => h.opens.length === 3);
    await new Promise((r) => setTimeout(r, 60));
    expect(h.audits.filter((a) => a.actionType === "github.pr.merge")).toEqual([]);
    expect(h.dispatched).toEqual([]);

    h.socket.emit(click("U_ALICE", "nimbus_confirm_open", requestId, "o1"));
    await until(() => h.opens.length === 4);
    h.socket.emit(submitFrame("U_ALICE", requestId, confirmTextOf(h.opens[3]?.view), "o2"));
    await until(() => h.dispatched.length === 1);
    await h.boot.service.stop();
  });

  test("the Reject button from the owner rejects; a replayed click finds nothing", async () => {
    const h = await harness();
    await h.boot.service.start();
    const { requestId } = await slackCard(h);
    h.socket.emit(click("U_ALICE", "nimbus_confirm_reject", requestId, "r1"));
    await until(() => h.audits.some((a) => a.actionType === "github.pr.merge"));
    expect(h.audits.find((a) => a.actionType === "github.pr.merge")?.hitlStatus).toBe("rejected");
    expect(h.dispatched).toEqual([]);
    h.socket.emit(click("U_ALICE", "nimbus_confirm_open", requestId, "r2"));
    await new Promise((r) => setTimeout(r, 40));
    expect(h.opens).toEqual([]);
    await h.boot.service.stop();
  });

  test("a text approve on a confirm card does not approve or spend it: the bot points to the form once", async () => {
    const h = await harness();
    await h.boot.service.start();
    const { requestId } = await slackCard(h);
    h.socket.emit(mention("C0", "U_ALICE", "@nimbus approve", "t1"));
    await until(() => h.posts.some((p) => p.text === CHATOPS_CONFIRM_USE_FORM_REPLY));
    expect(h.dispatched).toEqual([]);
    expect(h.audits.filter((a) => a.actionType === "github.pr.merge")).toEqual([]);
    // an unmapped user's approve gets no hint
    const before = h.posts.length;
    h.socket.emit(mention("C0", "U_EVE", "@nimbus approve", "t2"));
    await new Promise((r) => setTimeout(r, 40));
    expect(h.posts).toHaveLength(before);
    // the card is still live: the form still works
    h.socket.emit(click("U_ALICE", "nimbus_confirm_open", requestId, "t3"));
    await until(() => h.opens.length === 1);
    h.socket.emit(submitFrame("U_ALICE", requestId, confirmTextOf(h.opens[0]?.view), "t4"));
    await until(() => h.dispatched.length === 1);
    await h.boot.service.stop();
  });

  test("a text reject from the owner rejects; from a non-owner it leaves the card live", async () => {
    const h = await harness();
    await h.boot.service.start();
    const { requestId } = await slackCard(h);
    h.socket.emit(mention("C0", "U_BOB", "@nimbus reject", "x1"));
    h.socket.emit(mention("C0", "U_EVE", "@nimbus reject", "x2"));
    await new Promise((r) => setTimeout(r, 60));
    expect(h.audits.filter((a) => a.actionType === "github.pr.merge")).toEqual([]);
    h.socket.emit(mention("C0", "U_ALICE", "@nimbus reject", "x3"));
    await until(() => h.audits.some((a) => a.actionType === "github.pr.merge"));
    expect(h.audits.find((a) => a.actionType === "github.pr.merge")?.hitlStatus).toBe("rejected");
    expect(h.dispatched).toEqual([]);
    // the card is spent; a late open finds nothing
    h.socket.emit(click("U_ALICE", "nimbus_confirm_open", requestId, "x4"));
    await new Promise((r) => setTimeout(r, 30));
    expect(h.opens).toEqual([]);
    await h.boot.service.stop();
  });

  test("a views.open connector failure is logged (missing_scope named), the card stays live, and a retry works", async () => {
    const h = await harness();
    await h.boot.service.start();
    const { requestId } = await slackCard(h);
    h.failOpenWith.error = new Error("slack views.open: missing_scope");
    h.socket.emit(click("U_ALICE", "nimbus_confirm_open", requestId, "f1"));
    await until(() => h.errors.length === 1);
    expect(h.errors[0]?.fields["reason"]).toBe("missing_scope");
    h.failOpenWith.error = new Error("expired_trigger");
    h.socket.emit(click("U_ALICE", "nimbus_confirm_open", requestId, "f2"));
    await until(() => h.errors.length === 2);
    expect(h.errors[1]?.fields["reason"]).toBe("failed");

    delete h.failOpenWith.error;
    h.socket.emit(click("U_ALICE", "nimbus_confirm_open", requestId, "f3"));
    await until(() => h.opens.length === 1);
    h.socket.emit(submitFrame("U_ALICE", requestId, confirmTextOf(h.opens[0]?.view), "f4"));
    await until(() => h.dispatched.length === 1);
    await h.boot.service.stop();
  });

  test("a ledger failure on the modal open is contained: logged, nothing opened, card live", async () => {
    const h = await harness();
    await h.boot.service.start();
    const { requestId } = await slackCard(h);
    // Drop the ledger table: the modal's append now throws EgressAppendFailedError.
    fixture.db.exec("DROP TABLE egress_ledger");
    h.socket.emit(click("U_ALICE", "nimbus_confirm_open", requestId, "l1"));
    await until(() => h.errors.length === 1);
    expect(h.errors[0]?.fields["err"]).toBeInstanceOf(EgressAppendFailedError);
    expect(h.opens).toEqual([]);
    expect(h.dispatched).toEqual([]);
    await h.boot.service.stop();
  });

  test("a plain Wave 1-3 card is unchanged: text only, no blocks, a text approve dispatches", async () => {
    const h = await harness();
    await h.boot.service.start();
    h.socket.emit(
      mention("C0", "U_BOB", "@nimbus run deployment.rollback service=payment-service", "p1"),
    );
    await until(() => h.posts.some((p) => p.text.includes("Approval needed")));
    const card = h.posts.find((p) => p.text.includes("Approval needed"));
    expect(card?.blocks).toBeUndefined();
    expect(card?.text).toContain("Reply Approve/Reject.");
    h.socket.emit(mention("C0", "U_ALICE", "@nimbus approve", "p2"));
    await until(() => h.dispatched.length === 1);
    await h.boot.service.stop();
  });

  test("a confirm text over 512 characters posts no card: refused, not delegated, nothing dispatched", async () => {
    const h = await harness();
    await h.boot.service.start();
    h.socket.emit(
      mention(
        "C0",
        "U_BOB",
        `@nimbus run github.pr.merge service=payment-service owner=acme repo=${"r".repeat(600)} pullNumber=42`,
        "big",
      ),
    );
    await until(() => h.audits.some((a) => a.actionType === "github.pr.merge"));
    expect(h.posts.some((p) => p.blocks !== undefined)).toBe(false);
    expect(h.dispatched).toEqual([]);
    expect(h.audits.find((a) => a.actionType === "github.pr.merge")?.hitlStatus).toBe("rejected");
    await h.boot.service.stop();
  });

  test("the executor's own identity check failing falls back to a channel that cannot collect typed text: the fixed unsupported reply", async () => {
    // The mapper and the executor share `isOperatorValid`; only the executor's call runs inside
    // the request context, so this fails the I20 check alone, after the owner answered correctly.
    let failInExecutor = false;
    const h = await harness({
      overrides: {
        identity: {
          findScimByEmail: (e) => SCIM[e],
          isOperatorValid: () => !(failInExecutor && getChatopsApprovalContext() !== undefined),
        },
      },
    });
    await h.boot.service.start();
    const { requestId } = await slackCard(h);
    h.socket.emit(click("U_ALICE", "nimbus_confirm_open", requestId, "u1"));
    await until(() => h.opens.length === 1);
    failInExecutor = true;
    h.socket.emit(submitFrame("U_ALICE", requestId, confirmTextOf(h.opens[0]?.view), "u2"));
    await until(() => h.posts.some((p) => p.text === CHATOPS_CONFIRM_UNSUPPORTED_REPLY));
    expect(h.dispatched).toEqual([]);
    expect(
      JSON.parse(h.audits.find((a) => a.actionType === "github.pr.merge")?.actionJson ?? "{}")
        .confirm,
    ).toBe("unsupported_channel");
    await h.boot.service.stop();
  });

  test("an owner deprovisioned after the card cannot answer it: the submit is ignored and the card stays live", async () => {
    let active = true;
    const h = await harness({
      overrides: {
        identity: {
          findScimByEmail: (e) => {
            const scim = SCIM[e];
            return scim === undefined || e !== "alice@acme.com" ? scim : { ...scim, active };
          },
          isOperatorValid: () => true,
        },
      },
    });
    await h.boot.service.start();
    const { requestId } = await slackCard(h);
    h.socket.emit(click("U_ALICE", "nimbus_confirm_open", requestId, "d1"));
    await until(() => h.opens.length === 1);
    const text = confirmTextOf(h.opens[0]?.view);
    active = false;
    h.socket.emit(submitFrame("U_ALICE", requestId, text, "d2"));
    await new Promise((r) => setTimeout(r, 50));
    expect(h.dispatched).toEqual([]);
    expect(h.audits.filter((a) => a.actionType === "github.pr.merge")).toEqual([]);
    await h.boot.service.stop();
  });
});
