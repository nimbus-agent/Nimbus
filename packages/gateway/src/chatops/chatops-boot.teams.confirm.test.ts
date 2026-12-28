import { describe, expect, test } from "bun:test";
import { CHATOPS_CONFIRM_USE_FORM_REPLY } from "./chatops-boot.ts";
import {
  type Harness,
  setupChatopsBootConfirmTests,
  until,
  WAVE4,
} from "./testing/chatops-boot.confirm.test-helpers.ts";

const { harness } = setupChatopsBootConfirmTests();

describe("ChatOps typed confirmation: Teams (Phase 9.7 D0c)", () => {
  async function teamsCard(h: Harness): Promise<{ requestId: string; confirmText: string }> {
    // The request activity resolves only when the write is decided, so it is not awaited.
    void h.boot.teamsSurface?.onActivity({
      type: "message",
      id: "a-req",
      serviceUrl: "https://smba.example/emea/",
      from: { id: "29:bob" },
      conversation: { id: "19:conv" },
      text: WAVE4,
    });
    await until(() => h.posts.some((p) => p.attachments !== undefined));
    const card = h.posts.find((p) => p.attachments !== undefined);
    interface TeamsAtt {
      content: { actions: { data: { nimbusConfirm: string } }[]; body: { text?: string }[] };
    }
    const att = (card?.attachments as TeamsAtt[] | undefined)?.at(0);
    const requestId = att?.content.actions[0]?.data.nimbusConfirm ?? "";
    const instruction = att?.content.body[1]?.text ?? "";
    // Undo the Markdown escaping the card applies, for the display-only comparison below.
    const confirmText = instruction
      .replace("To approve, type exactly: ", "")
      .replaceAll(/\\([*_~`[\]()#])/g, "$1");
    return { requestId, confirmText };
  }

  const submit = (
    user: string,
    requestId: string,
    verdict: string,
    typed: unknown,
    id: string,
  ): unknown => ({
    type: "message",
    id,
    from: { id: user },
    conversation: { id: "19:conv" },
    value: { nimbusConfirm: requestId, verdict, typed },
  });

  test("a card submit with the exact text dispatches the write", async () => {
    const h = await harness({ teams: true });
    await h.boot.service.start();
    const { requestId, confirmText } = await teamsCard(h);
    expect(confirmText.length).toBeGreaterThan(0);
    await h.boot.teamsSurface?.onActivity(
      submit("29:alice", requestId, "approve", confirmText, "s1"),
    );
    await until(() => h.dispatched.length === 1);
    expect(h.dispatched[0]?.type).toBe("github.pr.merge");
    expect(
      JSON.parse(h.audits.find((a) => a.actionType === "github.pr.merge")?.actionJson ?? "{}")
        .confirm,
    ).toBe("matched");
    await h.boot.service.stop();
  });

  test("wrong text is denied and audited as mismatched", async () => {
    const h = await harness({ teams: true });
    await h.boot.service.start();
    const { requestId } = await teamsCard(h);
    await h.boot.teamsSurface?.onActivity(submit("29:alice", requestId, "approve", "nope", "s1"));
    await until(() => h.audits.some((a) => a.actionType === "github.pr.merge"));
    expect(JSON.parse(h.audits[0]?.actionJson ?? "{}").confirm).toBe("mismatched");
    expect(h.dispatched).toEqual([]);
    await h.boot.service.stop();
  });

  test("a non-owner submit and an unmapped submit spend nothing; the owner's correct submit still dispatches; a redelivery is a no-op", async () => {
    const h = await harness({ teams: true });
    await h.boot.service.start();
    const { requestId, confirmText } = await teamsCard(h);
    await h.boot.teamsSurface?.onActivity(
      submit("29:bob", requestId, "approve", confirmText, "s1"),
    );
    await h.boot.teamsSurface?.onActivity(submit("29:eve", requestId, "reject", "", "s2"));
    await new Promise((r) => setTimeout(r, 40));
    expect(h.audits.filter((a) => a.actionType === "github.pr.merge")).toEqual([]);
    await h.boot.teamsSurface?.onActivity(
      submit("29:alice", requestId, "approve", confirmText, "s3"),
    );
    await h.boot.teamsSurface?.onActivity(
      submit("29:alice", requestId, "approve", confirmText, "s3"),
    );
    await until(() => h.dispatched.length === 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(h.dispatched).toHaveLength(1);
    await h.boot.service.stop();
  });

  test("the owner's Reject submit rejects", async () => {
    const h = await harness({ teams: true });
    await h.boot.service.start();
    const { requestId } = await teamsCard(h);
    await h.boot.teamsSurface?.onActivity(submit("29:alice", requestId, "reject", "", "s1"));
    await until(() => h.audits.some((a) => a.actionType === "github.pr.merge"));
    expect(h.audits[0]?.hitlStatus).toBe("rejected");
    expect(h.dispatched).toEqual([]);
    await h.boot.service.stop();
  });

  test("a text approve in the Teams channel does not approve the card", async () => {
    const h = await harness({ teams: true });
    await h.boot.service.start();
    await teamsCard(h);
    await h.boot.teamsSurface?.onActivity({
      type: "message",
      id: "t1",
      from: { id: "29:alice" },
      conversation: { id: "19:conv" },
      text: "approve",
    });
    await until(() => h.posts.some((p) => p.text === CHATOPS_CONFIRM_USE_FORM_REPLY));
    expect(h.dispatched).toEqual([]);
    await h.boot.service.stop();
  });
});
