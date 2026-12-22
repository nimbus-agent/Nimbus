/**
 * Branches of `buildChatopsBoot` that `chatops-boot.test.ts` leaves unexercised. Every message here
 * enters through the Teams events surface, whose `onActivity` awaits the whole handling chain —
 * so each test awaits the real pipeline to completion instead of polling for a side effect.
 */
import { describe, expect, test } from "bun:test";
import { listEgress } from "../egress/egress-verify.ts";
import { buildChatopsBoot, type ChatopsBootDeps } from "./chatops-boot.ts";
import {
  CHANNEL,
  DEFAULT_CHANNELS,
  FakeVault,
  policyWith,
  refusals,
  setupChatopsBootCoverageTests,
  until,
} from "./testing/chatops-boot.coverage.test-helpers.ts";
import type { SocketLike } from "./transport/slack-socket-adapter.ts";

const fixture = setupChatopsBootCoverageTests();
const { bootTeams } = fixture;

describe("agent commands through the boot wiring", () => {
  test("before an invoker is bound, an agent command is refused with the not-available detail", async () => {
    const h = await bootTeams();
    await h.deliver("T_BOB", "@nimbus agent expert topicOrFile=redis");
    expect(refusals(h)).toEqual([
      {
        reason: "bad_agent_params",
        detail: "Agent commands are not available yet.",
        channelId: CHANNEL,
      },
    ]);
    expect(h.posts.map((p) => p.text)).toEqual(["Agent commands are not available yet."]);
  });

  test("a non-glossary agent's params reach the invoker unclamped", async () => {
    const h = await bootTeams();
    const seen: { agent: string; params: unknown }[] = [];
    h.boot.bindAgentInvoker((agent, params) => {
      seen.push({ agent, params });
      return Promise.resolve({ ok: true, markdown: "## Experts\n\n- alice" });
    });
    await h.deliver("T_BOB", "@nimbus agent expert topicOrFile=redis limit=50");
    // `limit` is above the glossary clamp (20); only glossary is ever clamped.
    expect(seen).toEqual([{ agent: "expert", params: { topicOrFile: "redis", limit: 50 } }]);
    expect(h.posts.at(-1)?.text).toContain("- alice");
    // The brief went out as an agent brief, not a generic reply.
    expect(listEgress(fixture.db, { limit: 10 }).map((e) => e.method)).toEqual([
      "chatops.agentBrief",
    ]);
  });

  test("an invoker failure is refused with the invoker's own detail and posts no brief", async () => {
    const h = await bootTeams();
    h.boot.bindAgentInvoker(() => Promise.resolve({ ok: false, detail: "limit must be <= 100" }));
    await h.deliver("T_BOB", "@nimbus agent expert topicOrFile=redis");
    expect(refusals(h)).toEqual([
      { reason: "bad_agent_params", detail: "limit must be <= 100", channelId: CHANNEL },
    ]);
    expect(h.posts.map((p) => p.text)).toEqual(["limit must be <= 100"]);
    expect(listEgress(fixture.db, { limit: 10 }).map((e) => e.method)).toEqual(["chatops.reply"]);
  });
});

describe("user lookup tolerance", () => {
  test("a non-object tool result resolves to no email (unmapped), never a crash", async () => {
    for (const raw of [null, "bob@acme.com"]) {
      const h = await bootTeams({
        runTool: (_p, toolId, args) => {
          if (toolId === "teams_user_info") return Promise.resolve(raw);
          if (toolId === "teams_chat_post") {
            const a = args as { text: string };
            return Promise.resolve({ ok: true, echoed: a.text });
          }
          throw new Error(`unexpected tool ${toolId}`);
        },
      });
      await h.deliver("T_BOB", "@nimbus who is on call?");
      expect(refusals(h).map((r) => r.reason)).toEqual(["unmapped_user"]);
      // Handled as "no email", not as a lookup that threw.
      expect(h.logs).toEqual([]);
    }
  });

  test("a content envelope with no text block is read as the raw result itself", async () => {
    const h = await bootTeams({
      runTool: (_p, toolId) => {
        if (toolId === "teams_user_info") {
          // No `text` block to unwrap, so the mail on the raw object is what identifies the user.
          return Promise.resolve({
            content: [{ type: "image", data: "..." }],
            mail: "bob@acme.com",
          });
        }
        if (toolId === "teams_chat_post") return Promise.resolve({ ok: true });
        throw new Error(`unexpected tool ${toolId}`);
      },
    });
    let asked: string | undefined;
    h.boot.bindAskEngine((query) => {
      asked = query;
      return Promise.resolve("answer");
    });
    await h.deliver("T_BOB", "@nimbus who is on call?");
    expect(refusals(h)).toEqual([]);
    expect(asked).toBe("who is on call?");
  });

  test("a non-Error thrown by the lookup is logged verbatim and the user is unmapped", async () => {
    const h = await bootTeams({
      runTool: (_p, toolId) => {
        if (toolId === "teams_user_info") return Promise.reject("graph throttled");
        if (toolId === "teams_chat_post") return Promise.resolve({ ok: true });
        throw new Error(`unexpected tool ${toolId}`);
      },
    });
    await h.deliver("T_BOB", "@nimbus who is on call?");
    expect(h.logs).toEqual(["chatops: teams user lookup failed: graph throttled"]);
    expect(refusals(h).map((r) => r.reason)).toEqual(["unmapped_user"]);
  });
});

describe("boot surface members", () => {
  test("replyTo a namespace notifies each policy notify channel of that namespace exactly once", async () => {
    const h = await bootTeams({
      channels: {
        [CHANNEL]: { namespace: "project:pay", unmapped: "refuse", notify: ["C_ALERT", "C_OPS"] },
        "19:conv-pay-2": { namespace: "project:pay", unmapped: "refuse", notify: ["C_ALERT"] },
        "19:conv-other": { namespace: "project:other", unmapped: "refuse", notify: ["C_OTHER"] },
      },
    });
    await h.boot.replyTo({ kind: "namespaceNotify", namespace: "project:pay" }, "deploy frozen");
    expect(h.posts).toEqual([
      { platform: "slack", channel: "C_ALERT", text: "deploy frozen" },
      { platform: "slack", channel: "C_OPS", text: "deploy frozen" },
    ]);
    expect(listEgress(fixture.db, { limit: 10 }).map((e) => e.method)).toEqual([
      "chatops.reply",
      "chatops.reply",
    ]);
  });

  test("requestOwnerApproval rejects until a local approver is bound, then delegates to it", async () => {
    const h = await bootTeams();
    await expect(h.boot.requestOwnerApproval("capture?", { id: 1 })).rejects.toThrow(
      "chatops: no local approver bound",
    );
    const asked: { prompt: string; details: unknown }[] = [];
    h.boot.bindLocalConsent((prompt, details) => {
      asked.push({ prompt, details });
      return Promise.resolve({ approved: true, answerSource: "human" as const });
    });
    expect(await h.boot.requestOwnerApproval("capture?", { id: 1 })).toEqual({
      approved: true,
      answerSource: "human",
    });
    expect(asked).toEqual([{ prompt: "capture?", details: { id: 1 } }]);
  });

  test("stop() stops the service's transports", async () => {
    const h = await bootTeams();
    expect(h.boot.service.status().platforms).toEqual([
      { name: "teams", connected: true, channels: 1 },
    ]);
    await h.boot.stop();
    expect(h.boot.service.status().platforms).toEqual([
      { name: "teams", connected: false, channels: 1 },
    ]);
  });
});

describe("slack transport wiring", () => {
  class ClosableSocket implements SocketLike {
    private closeCb: (() => void) | undefined;
    onMessage(_cb: (raw: string) => void): void {}
    onClose(cb: () => void): void {
      this.closeCb = cb;
    }
    send(_raw: string): void {}
    close(): void {}
    fireClose(): void {
      this.closeCb?.();
    }
  }

  function slackDeps(over: Partial<ChatopsBootDeps>): ChatopsBootDeps {
    return {
      cfg: {
        enabled: true,
        slackEnabled: true,
        teamsEnabled: false,
        botVaultEntry: "chatops-bot",
        identityCacheTtlSeconds: 900,
        teamsBotAppId: "",
      },
      policyGate: { enforced: () => policyWith(DEFAULT_CHANNELS) },
      runTool: () => Promise.resolve({ url: "wss://fake" }),
      db: fixture.db,
      vault: new FakeVault(),
      audit: { recordAudit: () => {} },
      dispatcher: { dispatch: () => Promise.resolve({ rolledBack: true }) },
      egressSink: { append: () => {} },
      log: () => {},
      ...over,
    };
  }

  test("an injected scheduleReconnect is what re-opens a dropped socket", async () => {
    const sockets: ClosableSocket[] = [];
    let opens = 0;
    const scheduled: { ms: number; fn: () => void }[] = [];
    const boot = await buildChatopsBoot(
      slackDeps({
        runTool: (_p, toolId) => {
          if (toolId === "slack_socket_open") opens += 1;
          return Promise.resolve({ url: "wss://fake" });
        },
        socketFactory: () => {
          const s = new ClosableSocket();
          sockets.push(s);
          return s;
        },
        scheduleReconnect: (ms, fn) => {
          scheduled.push({ ms, fn });
          return () => {};
        },
      }),
    );
    await boot.service.start();
    sockets[0]?.fireClose();
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.ms).toBeGreaterThan(0);
    scheduled[0]?.fn();
    await until(() => sockets.length === 2);
    expect(opens).toBe(2);
    expect(sockets).toHaveLength(2);
    await boot.stop();
  });

  test("without a socketFactory the boot still builds (the real factory is only used on start)", async () => {
    const boot = await buildChatopsBoot(slackDeps({}));
    expect(boot.service.status()).toEqual({
      enabled: true,
      platforms: [{ name: "slack", connected: false, channels: 1 }],
    });
    expect(boot.teamsSurface).toBeUndefined();
  });
});
