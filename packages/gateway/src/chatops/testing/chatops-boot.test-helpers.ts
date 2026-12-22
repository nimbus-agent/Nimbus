import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import type { EgressEntry } from "../../egress/egress-record.ts";
import type { PlannedAction } from "../../engine/types.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import type { EnforcedPolicy } from "../../policy/policy-gate.ts";
import type { ChatopsChannelBinding } from "../../policy/types.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { buildChatopsBoot, type ChatopsBootDeps } from "../chatops-boot.ts";
import type { RunChatopsTool } from "../chatops-tool-runner.ts";
import type { SocketLike } from "../transport/slack-socket-adapter.ts";

/**
 * Minimal in-memory NimbusVault (mirrors `policy/anchor-keypair.test.ts`'s `FakeVault`). Only
 * `get`/`set` are exercised by `ensureChannelSalt`.
 */
export class FakeVault implements NimbusVault {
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

export const SLACK_EMAILS: Record<string, string> = {
  U_BOB: "bob@acme.com",
  U_ALICE: "alice@acme.com",
};
export const SCIM: Record<
  string,
  { externalId: string; email: string; active: boolean; issuer: string }
> = {
  "bob@acme.com": { externalId: "ext-bob", email: "bob@acme.com", active: true, issuer: "idp" },
  "alice@acme.com": {
    externalId: "ext-alice",
    email: "alice@acme.com",
    active: true,
    issuer: "idp",
  },
};

export function enforcedWith(channels: Record<string, ChatopsChannelBinding>): EnforcedPolicy {
  return {
    retentionDays: 30,
    retentionMinDays: 0,
    hitlRequired: new Set<string>(),
    quorum: new Map(),
    capabilitiesDisabled: new Set(),
    chatops: {
      channels: new Map(Object.entries(channels)),
      ownership: new Map([
        ["payment-service", "alice@acme.com"],
        ["*", "oncall@acme.com"],
      ]),
    },
  };
}

export class FakeSocket implements SocketLike {
  private msgCb: ((raw: string) => void) | undefined;
  readonly sent: string[] = [];
  onMessage(cb: (raw: string) => void): void {
    this.msgCb = cb;
  }
  onClose(_cb: () => void): void {}
  send(raw: string): void {
    this.sent.push(raw);
  }
  close(): void {}
  emit(frame: unknown): void {
    this.msgCb?.(JSON.stringify(frame));
  }
}

export function mention(channel: string, user: string, text: string, ts: string): unknown {
  return {
    type: "events_api",
    envelope_id: `env-${ts}`,
    payload: { event: { type: "app_mention", channel, user, text, ts } },
  };
}

export async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

export interface Harness {
  socket: FakeSocket;
  posts: { platform: string; channel: string; text: string; serviceUrl?: string }[];
  dispatched: PlannedAction[];
  audits: { actionType: string; hitlStatus: string; actionJson: string }[];
  /** Recording fake for `ChatopsBootDeps.egressSink` (now required — I29 fix 3). */
  egressEntries: EgressEntry[];
  /**
   * A SINGLE ordered log that both `egressSink.append` and `dispatcher.dispatch` push onto as
   * they happen (I29 fix 3). Two SEPARATE arrays (or a length check on either) cannot detect a
   * regression that calls `dispatch()` before `egressSink.append()` — both would still end up
   * length 1 either way. Only a single shared, order-preserving log can prove append-before-
   * dispatch, which is the actual I29 guarantee under test.
   */
  order: string[];
  boot: Awaited<ReturnType<typeof buildChatopsBoot>>;
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupChatopsBootTests() {
  /** Real, migrated in-memory index DB + a fresh FakeVault per test — `buildChatopsBoot` now
   *  REQUIRES both (I29 chatops-class ledgering, salted channel hashing). */
  let db: Database;

  let vault: NimbusVault;

  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    vault = new FakeVault();
  });

  afterEach(() => {
    db.close();
  });

  async function buildHarness(overrides?: Partial<ChatopsBootDeps>): Promise<Harness> {
    const socket = new FakeSocket();
    const posts: Harness["posts"] = [];
    const dispatched: PlannedAction[] = [];
    const audits: Harness["audits"] = [];
    const egressEntries: EgressEntry[] = [];
    const order: string[] = [];

    const runTool: RunChatopsTool = (platform, toolId, args, opts) => {
      if (toolId === "slack_socket_open") return Promise.resolve({ url: "wss://fake" });
      if (toolId === "slack_user_info") {
        const user = (args as { user: string }).user;
        const email = SLACK_EMAILS[user];
        return Promise.resolve(
          email === undefined ? { user: {} } : { user: { profile: { email } } },
        );
      }
      if (toolId === "slack_chat_post" || toolId === "teams_chat_post") {
        const a = args as { channel?: string; conversationId?: string; text: string };
        posts.push({
          platform,
          channel: a.channel ?? a.conversationId ?? "",
          text: a.text,
          ...(opts?.serviceUrl === undefined ? {} : { serviceUrl: opts.serviceUrl }),
        });
        return Promise.resolve({ ok: true });
      }
      throw new Error(`unexpected tool ${toolId}`);
    };

    const deps: ChatopsBootDeps = {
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
          enforcedWith({
            C0: { namespace: "project:pay", unmapped: "refuse", notify: ["C_ALERT"] },
          }),
      },
      identity: {
        findScimByEmail: (email) => SCIM[email],
        isOperatorValid: () => true,
      },
      runTool,
      db,
      vault,
      audit: {
        recordAudit: (e) =>
          audits.push({
            actionType: e.actionType,
            hitlStatus: e.hitlStatus,
            actionJson: e.actionJson,
          }),
      },
      dispatcher: {
        dispatch: (action) => {
          order.push("dispatch");
          dispatched.push(action);
          return Promise.resolve({ rolledBack: true });
        },
      },
      // Recording fake, not NULL_EGRESS_SINK: this executor is dispatch-capable, so the default
      // harness proves the sink is actually consulted (see the I29 fix-3 regression test below).
      egressSink: {
        append: (entry) => {
          order.push("egress");
          egressEntries.push(entry);
        },
      },
      socketFactory: () => socket,
      log: () => {},
      ...overrides,
    };

    const boot = await buildChatopsBoot(deps);
    boot.bindAskEngine((query, namespace) =>
      Promise.resolve(`[${namespace}] answer to: ${query} → oncall = alice`),
    );
    return { socket, posts, dispatched, audits, egressEntries, order, boot };
  }

  return {
    get db() {
      return db;
    },
    set db(value: typeof db) {
      db = value;
    },
    get vault() {
      return vault;
    },
    buildHarness,
  };
}
