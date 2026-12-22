import { describe, expect, test } from "bun:test";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { TOOL_TYPE_MISMATCH_REASON } from "../engine/executor.ts";
import {
  buildChatopsBoot,
  CHATOPS_CONFIRM_UNSUPPORTED_REPLY,
  emailFromUserInfo,
} from "./chatops-boot.ts";
import type { RunChatopsTool } from "./chatops-tool-runner.ts";
import {
  enforcedWith,
  FakeSocket,
  mention,
  SCIM,
  SLACK_EMAILS,
  setupChatopsBootTests,
  until,
} from "./testing/chatops-boot.test-helpers.ts";

const fixture = setupChatopsBootTests();
const { buildHarness } = fixture;

describe("buildChatopsBoot — full production graph", () => {
  test("read: mapped user gets an engine answer in the originating channel", async () => {
    const h = await buildHarness();
    await h.boot.service.start();
    h.socket.emit(mention("C0", "U_BOB", "@nimbus who is on call for payment-service?", "1"));
    await until(() => h.posts.length === 1);
    expect(h.posts[0]?.channel).toBe("C0");
    expect(h.posts[0]?.text).toContain("project:pay");
    expect(h.posts[0]?.text).toContain("oncall = alice");
    await h.boot.service.stop();
  });

  test("write: owner-routed card → owner approves → dispatched + audit approved", async () => {
    const h = await buildHarness();
    await h.boot.service.start();
    h.socket.emit(
      mention(
        "C0",
        "U_BOB",
        "@nimbus run deployment.rollback service=payment-service version=v1.4",
        "2",
      ),
    );
    await until(() => h.posts.some((p) => p.text.includes("Approval needed")));
    const card = h.posts.find((p) => p.text.includes("Approval needed"));
    expect(card?.channel).toBe("C0"); // server-derived originating channel (no DMs in scope)
    expect(card?.text).toContain("alice@acme.com");

    h.socket.emit(mention("C0", "U_ALICE", "@nimbus approve", "3"));
    await until(() => h.dispatched.length === 1);
    expect(h.dispatched[0]?.type).toBe("deployment.rollback");
    expect(h.dispatched[0]?.payload).toEqual({ service: "payment-service", version: "v1.4" });
    const gateRow = h.audits.find((a) => a.actionType === "deployment.rollback");
    expect(gateRow?.hitlStatus).toBe("approved");
    // The WIRE form: every Slack post is escaped at the ledger wrapper (`toWireText`), so the
    // reply's "&" leaves as "&amp;" — Slack renders it back as "&".
    await until(() => h.posts.some((p) => p.text.includes("approved &amp; executed")));
    await h.boot.service.stop();
  });

  test("write: a Wave 4 action posts a type-to-confirm card (blocks + the typed-text line), dispatches nothing until the form answers (Phase 9.7 D0c)", async () => {
    const h = await buildHarness();
    await h.boot.service.start();
    h.socket.emit(
      mention(
        "C0",
        "U_BOB",
        "@nimbus run github.pr.merge service=payment-service owner=acme repo=api pullNumber=42",
        "w4",
      ),
    );
    await until(() => h.posts.length >= 1);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]?.channel).toBe("C0");
    expect(h.posts[0]?.text).toContain("To approve, type exactly: github/merge acme/api#42");
    expect(h.posts[0]?.text).not.toBe(CHATOPS_CONFIRM_UNSUPPORTED_REPLY);
    expect(h.dispatched).toEqual([]);
    expect(h.audits.some((a) => a.actionType === "github.pr.merge")).toBe(false);
    await h.boot.service.stop();
  });

  test("write: a plain-approval type naming a Wave 4 tool is refused before any card (I53 pairing)", async () => {
    const h = await buildHarness();
    await h.boot.service.start();
    h.socket.emit(
      mention(
        "C0",
        "U_BOB",
        "@nimbus run pipeline.trigger service=payment-service mcpToolId=jenkins_jenkins_build_trigger jobName=x",
        "pair",
      ),
    );
    await until(() => h.audits.some((a) => a.actionType === "pipeline.trigger"));
    expect(h.posts.some((p) => p.text.includes("Approval needed"))).toBe(false);
    expect(h.dispatched).toEqual([]);
    const row = h.audits.find((a) => a.actionType === "pipeline.trigger");
    expect(row?.hitlStatus).toBe("rejected");
    expect(JSON.parse(row?.actionJson ?? "{}").hitlRejectReason).toBe(TOOL_TYPE_MISMATCH_REASON);
    await h.boot.service.stop();
  });

  test("write: owner rejects → no dispatch + audit rejected", async () => {
    const h = await buildHarness();
    await h.boot.service.start();
    h.socket.emit(
      mention("C0", "U_BOB", "@nimbus run deployment.rollback service=payment-service", "4"),
    );
    await until(() => h.posts.some((p) => p.text.includes("Approval needed")));
    h.socket.emit(mention("C0", "U_ALICE", "@nimbus reject", "5"));
    await until(() => h.audits.some((a) => a.actionType === "deployment.rollback"));
    expect(h.dispatched).toHaveLength(0);
    expect(h.audits.find((a) => a.actionType === "deployment.rollback")?.hitlStatus).toBe(
      "rejected",
    );
    await until(() => h.posts.some((p) => p.text.includes("rejected")));
    await h.boot.service.stop();
  });

  test("write: NON-owner approve click is not honored (I20) → falls back + rejects fail-closed", async () => {
    const h = await buildHarness();
    await h.boot.service.start();
    h.socket.emit(
      mention("C0", "U_BOB", "@nimbus run deployment.rollback service=payment-service", "6"),
    );
    await until(() => h.posts.some((p) => p.text.includes("Approval needed")));
    // bob (requester, not the owner) clicks approve — I20 must refuse to honor it and the
    // default local-consent fallback (no approver bound) fails closed.
    h.socket.emit(mention("C0", "U_BOB", "@nimbus approve", "7"));
    await until(() => h.audits.some((a) => a.actionType === "deployment.rollback"));
    expect(h.dispatched).toHaveLength(0);
    expect(h.audits.find((a) => a.actionType === "deployment.rollback")?.hitlStatus).toBe(
      "rejected",
    );
    await h.boot.service.stop();
  });

  test("unmapped user under refuse mode → refusal reply + refusal audit row", async () => {
    const h = await buildHarness();
    await h.boot.service.start();
    h.socket.emit(mention("C0", "U_EVE", "@nimbus who is on call?", "8"));
    await until(() => h.audits.some((a) => a.actionType === "chatops.refusal"));
    const refusal = h.audits.find((a) => a.actionType === "chatops.refusal");
    expect(refusal?.hitlStatus).toBe("not_required");
    expect(refusal?.actionJson).toContain("unmapped_user");
    await until(() => h.posts.some((p) => p.text.includes("not enrolled")));
    await h.boot.service.stop();
  });

  test("unbound channel → bot stays silent (fail-closed)", async () => {
    const h = await buildHarness();
    await h.boot.service.start();
    h.socket.emit(mention("C_UNBOUND", "U_BOB", "@nimbus hello", "9"));
    // Give the pipeline a beat; nothing may be posted or audited.
    await new Promise((r) => setTimeout(r, 50));
    expect(h.posts).toHaveLength(0);
    expect(h.audits).toHaveLength(0);
    await h.boot.service.stop();
  });

  test("I23: every operational post lands in the originating channel or a policy notify channel", async () => {
    const h = await buildHarness();
    await h.boot.service.start();
    h.socket.emit(mention("C0", "U_BOB", "@nimbus status of payment-service?", "10"));
    h.socket.emit(
      mention("C0", "U_BOB", "@nimbus run deployment.rollback service=payment-service", "11"),
    );
    await until(() => h.posts.some((p) => p.text.includes("Approval needed")));
    h.socket.emit(mention("C0", "U_ALICE", "@nimbus approve", "12"));
    // The WIRE form: every Slack post is escaped at the ledger wrapper (`toWireText`), so the
    // reply's "&" leaves as "&amp;" — Slack renders it back as "&".
    await until(() => h.posts.some((p) => p.text.includes("approved &amp; executed")));
    expect(h.posts.every((p) => p.channel === "C0" || p.channel === "C_ALERT")).toBe(true);
    await h.boot.service.stop();
  });

  test("isSenderMapped distinguishes enrolled from unmapped senders (Slice 6c intercept gate)", async () => {
    const h = await buildHarness();
    await h.boot.service.start();
    expect(await h.boot.isSenderMapped("slack", "U_BOB")).toBe(true);
    expect(await h.boot.isSenderMapped("slack", "U_EVE")).toBe(false);
    await h.boot.service.stop();
  });

  test("rpcCtx: status reflects transports; testParse parses a known write", async () => {
    const h = await buildHarness();
    expect(h.boot.rpcCtx.status().enabled).toBe(true);
    expect(h.boot.rpcCtx.status().platforms.map((p) => p.name)).toEqual(["slack"]);
    const parsed = h.boot.rpcCtx.testParse("run deployment.rollback service=payment-service") as {
      kind: string;
      actionType?: string;
    };
    expect(parsed.kind).toBe("write");
    expect(parsed.actionType).toBe("deployment.rollback");
  });

  test("teams surface: records the activity serviceUrl and threads it into replies", async () => {
    const h = await buildHarness({
      cfg: {
        enabled: true,
        slackEnabled: false,
        teamsEnabled: true,
        botVaultEntry: "chatops-bot",
        identityCacheTtlSeconds: 900,
        teamsBotAppId: "app-1",
      },
      policyGate: {
        enforced: () =>
          enforcedWith({
            "19:conv": { namespace: "project:pay", unmapped: "public-read", notify: [] },
          }),
      },
      validateTeamsJwt: (header) => Promise.resolve(header === "Bearer good"),
    });
    await h.boot.service.start();
    const surface = h.boot.teamsSurface;
    expect(surface).toBeDefined();
    expect(surface?.teamsBotAppId).toBe("app-1");
    expect(await surface?.validateBotJwt("Bearer bad", 0)).toBe(false);
    await surface?.onActivity({
      type: "message",
      id: "a1",
      serviceUrl: "https://smba.example/emea/",
      from: { id: "T_USER" },
      conversation: { id: "19:conv" },
      text: "<at>nimbus</at> what changed today?",
    });
    await until(() => h.posts.length === 1);
    expect(h.posts[0]?.platform).toBe("teams");
    expect(h.posts[0]?.channel).toBe("19:conv");
    expect(h.posts[0]?.serviceUrl).toBe("https://smba.example/emea/");
    await h.boot.service.stop();
  });

  test("teams surface is absent when no JWT validator is wired (fail-closed)", async () => {
    const h = await buildHarness({
      cfg: {
        enabled: true,
        slackEnabled: true,
        teamsEnabled: true,
        botVaultEntry: "chatops-bot",
        identityCacheTtlSeconds: 900,
        teamsBotAppId: "app-1",
      },
    });
    expect(h.boot.teamsSurface).toBeUndefined();
  });

  test("read before bindAskEngine → the default not-available placeholder is posted", async () => {
    // The askEngine local starts as a placeholder; a read that arrives before index.ts late-binds
    // the engine must still reply (with the placeholder) rather than throw.
    const socket = new FakeSocket();
    const posts: { channel: string; text: string }[] = [];
    const runTool: RunChatopsTool = (_p, toolId, args) => {
      if (toolId === "slack_socket_open") return Promise.resolve({ url: "wss://fake" });
      if (toolId === "slack_user_info") {
        const user = (args as { user: string }).user;
        const email = SLACK_EMAILS[user];
        return Promise.resolve(
          email === undefined ? { user: {} } : { user: { profile: { email } } },
        );
      }
      if (toolId === "slack_chat_post") {
        const a = args as { channel: string; text: string };
        posts.push({ channel: a.channel, text: a.text });
        return Promise.resolve({ ok: true });
      }
      throw new Error(`unexpected ${toolId}`);
    };
    const boot = await buildChatopsBoot({
      cfg: {
        enabled: true,
        slackEnabled: true,
        teamsEnabled: false,
        botVaultEntry: "chatops-bot",
        identityCacheTtlSeconds: 900,
        teamsBotAppId: "",
      },
      policyGate: {
        enforced: () =>
          enforcedWith({ C0: { namespace: "project:pay", unmapped: "refuse", notify: [] } }),
      },
      identity: { findScimByEmail: (email) => SCIM[email], isOperatorValid: () => true },
      runTool,
      db: fixture.db,
      vault: fixture.vault,
      audit: { recordAudit: () => {} },
      dispatcher: { dispatch: () => Promise.resolve({}) },
      egressSink: NULL_EGRESS_SINK,
      socketFactory: () => socket,
      log: () => {},
    });
    // Intentionally NOT calling boot.bindAskEngine — exercise the default askEngine placeholder.
    await boot.service.start();
    socket.emit(mention("C0", "U_BOB", "@nimbus who is on call for payment-service?", "30"));
    await until(() => posts.length === 1);
    expect(posts[0]?.text).toContain("not available yet");
    await boot.service.stop();
  });

  test("local-consent fallback: a bound approver honors the non-delegate write (line 193)", async () => {
    // A non-owner click is not honored as a delegate (I20); the executor then falls back to the
    // bound local consent channel. Binding an approve-returning consent drives the dispatch.
    const h = await buildHarness();
    h.boot.bindLocalConsent(() =>
      Promise.resolve({ approved: true, answerSource: "human" as const }),
    );
    await h.boot.service.start();
    h.socket.emit(
      mention("C0", "U_BOB", "@nimbus run deployment.rollback service=payment-service", "31"),
    );
    await until(() => h.posts.some((p) => p.text.includes("Approval needed")));
    // bob (requester, not owner) approves → delegate refused → local fallback approves → dispatch.
    h.socket.emit(mention("C0", "U_BOB", "@nimbus approve", "32"));
    await until(() => h.dispatched.length === 1);
    expect(h.dispatched[0]?.type).toBe("deployment.rollback");
    expect(h.audits.find((a) => a.actionType === "deployment.rollback")?.hitlStatus).toBe(
      "approved",
    );
    await h.boot.service.stop();
  });

  test("local-consent fallback receives the executor's prompt text and details verbatim (A2 F1 pin)", async () => {
    // Accepted exception: on the ChatOps local fallback the assemble.ts wrapper broadcasts the
    // prompt (not the details) to the owner's local IPC sessions, so a connector write's typed
    // preview reaches every local session on this path. This pins that the executor's prompt is
    // handed to the fallback unchanged; changing that path is a deliberate act, not drift.
    const h = await buildHarness();
    const asked: { prompt: string; details: unknown }[] = [];
    h.boot.bindLocalConsent((prompt, details) => {
      asked.push({ prompt, details });
      return Promise.resolve({ approved: true, answerSource: "human" as const });
    });
    await h.boot.service.start();
    h.socket.emit(
      mention("C0", "U_BOB", "@nimbus run deployment.rollback service=payment-service", "31c"),
    );
    await until(() => h.posts.some((p) => p.text.includes("Approval needed")));
    h.socket.emit(mention("C0", "U_BOB", "@nimbus approve", "32c"));
    await until(() => asked.length === 1);
    expect(asked[0]?.prompt).toContain("deployment.rollback");
    expect(asked[0]?.prompt).toContain("payment-service");
    expect(asked[0]?.details).toEqual({ service: "payment-service" });
    await h.boot.service.stop();
  });
});

describe("emailFromUserInfo", () => {
  test("slack: reads user.profile.email; empty/missing → undefined", () => {
    expect(emailFromUserInfo("slack", { user: { profile: { email: "a@b.com" } } })).toBe("a@b.com");
    expect(emailFromUserInfo("slack", { user: { profile: { email: "" } } })).toBeUndefined();
    expect(emailFromUserInfo("slack", { user: {} })).toBeUndefined();
    expect(emailFromUserInfo("slack", null)).toBeUndefined();
    expect(emailFromUserInfo("slack", "not-an-object")).toBeUndefined();
  });

  test("teams: reads mail / userPrincipalName from the top object or items/value lists", () => {
    expect(emailFromUserInfo("teams", { mail: "t@b.com" })).toBe("t@b.com");
    expect(emailFromUserInfo("teams", { userPrincipalName: "upn@b.com" })).toBe("upn@b.com");
    expect(emailFromUserInfo("teams", { value: [{ mail: "v@b.com" }] })).toBe("v@b.com");
    expect(emailFromUserInfo("teams", { items: [{ userPrincipalName: "i@b.com" }] })).toBe(
      "i@b.com",
    );
    // Empty lists / no email anywhere → undefined.
    expect(emailFromUserInfo("teams", { value: [], items: [] })).toBeUndefined();
    expect(emailFromUserInfo("teams", { other: "x" })).toBeUndefined();
    expect(emailFromUserInfo("teams", undefined)).toBeUndefined();
  });
});
