import { describe, expect, test } from "bun:test";
import { EgressAppendFailedError } from "../egress/model-egress.ts";
import {
  CHANNEL,
  refusals,
  setupChatopsBootCoverageTests,
  until,
} from "./testing/chatops-boot.coverage.test-helpers.ts";

const { bootTeams } = setupChatopsBootCoverageTests();

describe("write routing edges", () => {
  test("an owner with no active Nimbus identity is refused before any card is posted", async () => {
    const h = await bootTeams();
    const noIdentity = {
      reason: "no_owner",
      detail: "Owner 'oncall@acme.com' has no Nimbus identity.",
      channelId: CHANNEL,
    };
    // `checkout` falls to the `*` owner, oncall@acme.com, who has no SCIM entry at all...
    await h.deliver("T_BOB", "@nimbus run deployment.rollback service=checkout");
    expect(refusals(h)).toEqual([noIdentity]);
    // ...and a deactivated SCIM entry counts the same as none.
    h.scim.set("oncall@acme.com", {
      externalId: "ext-oncall",
      email: "oncall@acme.com",
      active: false,
      issuer: "idp",
    });
    await h.deliver("T_BOB", "@nimbus run deployment.rollback service=checkout");
    expect(refusals(h)).toEqual([noIdentity, noIdentity]);
    expect(h.posts.some((p) => p.text.includes("Approval needed"))).toBe(false);
    expect(h.dispatched).toHaveLength(0);
  });

  test("an unmapped user's approve does not spend the card; the owner's later click still does", async () => {
    const h = await bootTeams();
    const card = h.nextCard();
    const write = h.deliver("T_BOB", "@nimbus run deployment.rollback service=payment-service");
    await card;

    await h.deliver("T_EVE", "approve"); // no email for T_EVE → unmapped
    expect(h.dispatched).toHaveLength(0);

    await h.deliver("T_ALICE", "approve");
    await write;
    expect(h.dispatched.map((a) => a.type)).toEqual(["deployment.rollback"]);
    expect(h.audits.find((a) => a.actionType === "deployment.rollback")?.hitlStatus).toBe(
      "approved",
    );
  });

  test("a card post that fails never clears a NEWER card pending in the same channel", async () => {
    // The first card's post is held open so a second write can register its own card in the
    // channel BEFORE the first post fails; that failure may only clear its OWN pending entry.
    const emails = new Map([
      ["T_BOB", "bob@acme.com"],
      ["T_ALICE", "alice@acme.com"],
    ]);
    let failFirstCard: ((e: Error) => void) | undefined;
    let cardPosts = 0;
    const h = await bootTeams({
      runTool: (_platform, toolId, args) => {
        if (toolId === "teams_user_info") {
          const email = emails.get((args as { userId: string }).userId);
          return Promise.resolve(email === undefined ? {} : { mail: email });
        }
        if (toolId === "teams_chat_post") {
          if ((args as { text: string }).text.includes("Approval needed")) {
            cardPosts += 1;
            if (cardPosts === 1) {
              return new Promise((_resolve, reject) => {
                failFirstCard = reject;
              });
            }
          }
          return Promise.resolve({ ok: true });
        }
        throw new Error(`unexpected tool ${toolId}`);
      },
    });

    const write1 = h.deliver(
      "T_BOB",
      "@nimbus run deployment.rollback service=payment-service env=prod",
    );
    await until(() => failFirstCard !== undefined);
    const write2 = h.deliver(
      "T_BOB",
      "@nimbus run deployment.rollback service=payment-service env=staging",
    );
    await until(() => cardPosts === 2);

    failFirstCard?.(new Error("teams 503"));
    await expect(write1).rejects.toThrow("teams 503");

    // The owner's approve still finds the SECOND card live and resolves it.
    await h.deliver("T_ALICE", "approve");
    await until(() => h.dispatched.length === 1);
    await write2;
    expect(h.dispatched.map((a) => a.payload)).toEqual([
      { service: "payment-service", env: "staging" },
    ]);
  });

  test("an owner deprovisioned between click and honor is not honored (live SCIM check)", async () => {
    const h = await bootTeams();
    // A second account bound to the owner's externalId, still active, does the clicking.
    h.emails.set("T_ALICE_ALT", "alice.alt@acme.com");
    h.scim.set("alice.alt@acme.com", {
      externalId: "ext-alice",
      email: "alice.alt@acme.com",
      active: true,
      issuer: "idp",
    });
    const card = h.nextCard();
    const write = h.deliver("T_BOB", "@nimbus run deployment.rollback service=payment-service");
    await card;
    // The ownership email's identity is deactivated while the card is pending.
    h.scim.set("alice@acme.com", {
      externalId: "ext-alice",
      email: "alice@acme.com",
      active: false,
      issuer: "idp",
    });
    await h.deliver("T_ALICE_ALT", "approve");
    await write;
    // Not honored → local-owner fallback → no approver bound → fail-closed reject.
    expect(h.dispatched).toHaveLength(0);
    expect(h.audits.find((a) => a.actionType === "deployment.rollback")?.hitlStatus).toBe(
      "rejected",
    );
  });
});

describe("command interception", () => {
  test("an intercepted command never reaches the router", async () => {
    const intercepted: string[] = [];
    const h = await bootTeams({
      interceptCommand: (m) => {
        intercepted.push(m.text);
        return Promise.resolve(true);
      },
    });
    let asked = false;
    h.boot.bindAskEngine(() => {
      asked = true;
      return Promise.resolve("answer");
    });
    await h.deliver("T_BOB", "@nimbus tribal capture 42");
    expect(intercepted).toEqual(["@nimbus tribal capture 42"]);
    expect(asked).toBe(false);
    expect(h.posts).toHaveLength(0);
  });

  test("a declined interception falls through to the router", async () => {
    const h = await bootTeams({ interceptCommand: () => Promise.resolve(false) });
    h.boot.bindAskEngine((query, namespace) => Promise.resolve(`[${namespace}] ${query}`));
    await h.deliver("T_BOB", "@nimbus what changed?");
    expect(h.posts.map((p) => p.text)).toEqual(["[project:pay] what changed?"]);
  });
});

describe("message-seam error containment", () => {
  test("an error that is not an egress-append failure still propagates", async () => {
    const errors: unknown[] = [];
    const h = await bootTeams({ logError: (fields) => errors.push(fields) });
    h.boot.bindAskEngine(() => Promise.reject(new Error("engine exploded")));
    await expect(h.deliver("T_BOB", "@nimbus what changed?")).rejects.toThrow("engine exploded");
    expect(errors).toEqual([]);
  });

  test("an egress failure without chatops context is contained and logged with the message's channel", async () => {
    const errors: { fields: Readonly<Record<string, unknown>>; msg: string }[] = [];
    const h = await bootTeams({ logError: (fields, msg) => errors.push({ fields, msg }) });
    // E.g. a model-class append failing inside the ask path: no chatops post kind or channel.
    const cause = new Error("SQLITE_BUSY");
    h.boot.bindAskEngine(() => Promise.reject(new EgressAppendFailedError(cause)));
    await h.deliver("T_BOB", "@nimbus what changed?");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.msg).toBe(
      "chatops: outbound post blocked — egress ledger append failed, nothing was posted",
    );
    expect(errors[0]?.fields["channelId"]).toBe(CHANNEL);
    expect(errors[0]?.fields["postKind"]).toBe("unknown");
    expect(errors[0]?.fields["platform"]).toBe("teams");
    expect(h.posts).toHaveLength(0);
  });

  test("without a logError dep the failure falls back to the plain log", async () => {
    const h = await bootTeams();
    h.boot.bindAskEngine(() =>
      Promise.reject(new EgressAppendFailedError(new Error("disk full"), { chatopsPostKind: 7 })),
    );
    await h.deliver("T_BOB", "@nimbus what changed?");
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toStartWith("chatops: outbound post blocked");
    expect(h.logs[0]).toContain(`"postKind":"unknown"`);
    expect(h.logs[0]).toContain(`"channelId":"${CHANNEL}"`);
  });
});
