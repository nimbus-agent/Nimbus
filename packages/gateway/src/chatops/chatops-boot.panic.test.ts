// `nimbus panic` and ChatOps outbound posts (I23): once the gateway's panic latch is tripped, every
// operational post refuses with `panic_latched` before it is ledgered or sent — the bot
// credentials may be on a stolen laptop, so nothing more goes out on them from this process.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildLedgeredChatPosts, buildLedgeredConfirmModal } from "../egress/chatops-egress.ts";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { listEgress } from "../egress/egress-verify.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { PANIC_LATCHED, PanicLatch } from "../panic/panic-latch.ts";
import type { EnforcedPolicy } from "../policy/policy-gate.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { buildChatopsBoot } from "./chatops-boot.ts";
import type { RunChatopsTool } from "./chatops-tool-runner.ts";
import type { SocketLike } from "./transport/slack-socket-adapter.ts";

class FakeSocket implements SocketLike {
  private msgCb: ((raw: string) => void) | undefined;
  onMessage(cb: (raw: string) => void): void {
    this.msgCb = cb;
  }
  onClose(_cb: () => void): void {}
  send(_raw: string): void {}
  close(): void {}
  emit(frame: unknown): void {
    this.msgCb?.(JSON.stringify(frame));
  }
}

class FakeVault implements NimbusVault {
  private readonly store = new Map<string, string>();
  get(key: string): Promise<string | null> {
    return Promise.resolve(this.store.get(key) ?? null);
  }
  set(key: string, value: string): Promise<void> {
    this.store.set(key, value);
    return Promise.resolve();
  }
  delete(_key: string): Promise<void> {
    throw new Error("delete must not be called by this boot path");
  }
  listKeys(_prefix?: string): Promise<string[]> {
    throw new Error("listKeys must not be called by this boot path");
  }
}

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
});
afterEach(() => {
  db.close();
});

const PIN = "C0123ABCD";

function policy(): EnforcedPolicy {
  return {
    retentionDays: 30,
    retentionMinDays: 0,
    hitlRequired: new Set<string>(),
    quorum: new Map(),
    capabilitiesDisabled: new Set(),
    chatops: {
      channels: new Map([["C0", { namespace: "project:pay", unmapped: "refuse", notify: [PIN] }]]),
      ownership: new Map([["*", "oncall@acme.com"]]),
    },
  };
}

async function boot(latch: PanicLatch) {
  const calls: string[] = [];
  const socket = new FakeSocket();
  const runTool: RunChatopsTool = (_platform, toolId) => {
    if (toolId === "slack_socket_open") return Promise.resolve({ url: "wss://fake" });
    if (toolId === "slack_user_info") {
      return Promise.resolve({ user: { profile: { email: "bob@acme.com" } } });
    }
    calls.push(toolId);
    return Promise.resolve({ ok: true });
  };
  const b = await buildChatopsBoot({
    cfg: {
      enabled: true,
      slackEnabled: true,
      teamsEnabled: false,
      botVaultEntry: "chatops-bot",
      identityCacheTtlSeconds: 900,
      teamsBotAppId: "",
    },
    policyGate: { enforced: policy },
    identity: {
      findScimByEmail: (email) => ({ externalId: "ext-bob", email, active: true, issuer: "idp" }),
      isOperatorValid: () => true,
    },
    socketFactory: () => socket,
    watcherPinnedChannel: PIN,
    orgPolicyActive: () => false,
    runTool,
    db,
    vault: new FakeVault(),
    audit: { recordAudit: () => {} },
    dispatcher: { dispatch: () => Promise.resolve({}) },
    egressSink: NULL_EGRESS_SINK,
    log: () => {},
    panicLatch: latch,
  });
  return { b, calls, socket };
}

describe("ChatOps outbound posts under the panic latch (I23)", () => {
  test("before the latch trips, a pushed brief and both watcher notices post and ledger", async () => {
    const { b, calls } = await boot(new PanicLatch());
    expect(await b.postPushedBrief("project:pay", "P1 · svc")).toBe(1);
    expect(await b.postWatcherNotice("project:pay", "notice")).toBe(1);
    expect(await b.postWatcherNoticePinned("notice")).toBe(1);
    expect(calls).toEqual(["slack_chat_post", "slack_chat_post", "slack_chat_post"]);
    expect(listEgress(db, { limit: 10 })).toHaveLength(3);
  });

  test("after latch.trip(), every outbound post refuses with panic_latched: nothing sent, nothing ledgered", async () => {
    const latch = new PanicLatch();
    const { b, calls } = await boot(latch);
    latch.trip();
    await expect(b.postPushedBrief("project:pay", "P1 · svc")).rejects.toThrow(PANIC_LATCHED);
    await expect(b.postWatcherNotice("project:pay", "notice")).rejects.toThrow(PANIC_LATCHED);
    await expect(b.postWatcherNoticePinned("notice")).rejects.toThrow(PANIC_LATCHED);
    await expect(
      b.replyTo({ kind: "originating", platform: "slack", channelId: "C0" }, "hi"),
    ).rejects.toThrow(PANIC_LATCHED);
    expect(calls).toEqual([]);
    expect(listEgress(db, { limit: 10 })).toHaveLength(0);
  });

  test("a reply still in flight when the latch trips is refused and contained (no crash, nothing sent)", async () => {
    const latch = new PanicLatch();
    const { b, calls, socket } = await boot(latch);
    let release: (() => void) | undefined;
    let asked = false;
    b.bindAskEngine(async () => {
      asked = true;
      await new Promise<void>((r) => {
        release = r;
      });
      return "answer";
    });
    await b.service.start();
    socket.emit({
      type: "events_api",
      envelope_id: "env-1",
      payload: {
        event: { type: "app_mention", channel: "C0", user: "U_BOB", text: "@nimbus who?", ts: "1" },
      },
    });
    const start = Date.now();
    while (!asked && Date.now() - start < 2000) await new Promise((r) => setTimeout(r, 10));
    expect(asked).toBe(true);
    latch.trip();
    await b.service.stop();
    release?.();
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toEqual([]);
    expect(listEgress(db, { limit: 10 })).toHaveLength(0);
  });

  test("the shared factory refuses every post kind and the confirm modal under a tripped latch", async () => {
    const latch = new PanicLatch();
    latch.trip();
    const sent: string[] = [];
    const posts = buildLedgeredChatPosts(
      db,
      (_p, channelId) => {
        sent.push(channelId);
        return Promise.resolve();
      },
      "c2FsdA==",
      Date.now,
      latch,
    );
    for (const post of Object.values(posts)) {
      await expect(post("slack", "C1", "x")).rejects.toThrow(PANIC_LATCHED);
    }
    const modal = buildLedgeredConfirmModal(
      db,
      () => {
        sent.push("modal");
        return Promise.resolve();
      },
      "c2FsdA==",
      Date.now,
      latch,
    );
    await expect(modal("C1", "trigger", {})).rejects.toThrow(PANIC_LATCHED);
    expect(sent).toEqual([]);
    expect(listEgress(db, { limit: 10 })).toHaveLength(0);
  });
});
