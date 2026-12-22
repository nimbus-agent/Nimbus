import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import type { PlannedAction } from "../../engine/types.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import type { EnforcedPolicy } from "../../policy/policy-gate.ts";
import type { ChatopsChannelBinding } from "../../policy/types.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { ChatopsBoot } from "../chatops-boot.ts";
import { buildChatopsBoot, type ChatopsBootDeps } from "../chatops-boot.ts";
import type { RunChatopsTool } from "../chatops-tool-runner.ts";
import type { ScimMatch } from "../identity-mapper.ts";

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

export const CHANNEL = "19:conv-pay";

export function policyWith(channels: Record<string, ChatopsChannelBinding>): EnforcedPolicy {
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

export const DEFAULT_CHANNELS: Record<string, ChatopsChannelBinding> = {
  [CHANNEL]: { namespace: "project:pay", unmapped: "refuse", notify: [] },
};

export type Post = { platform: string; channel: string; text: string };

export interface Harness {
  readonly boot: ChatopsBoot;
  readonly posts: Post[];
  readonly audits: { actionType: string; hitlStatus: string; actionJson: string }[];
  readonly dispatched: PlannedAction[];
  readonly logs: string[];
  /** Mutable SCIM directory, keyed by email — tests may deprovision an entry mid-flow. */
  readonly scim: Map<string, ScimMatch>;
  /** Teams user id → the email `teams_user_info` returns for it. */
  readonly emails: Map<string, string>;
  /** Resolves with the next approval card posted. */
  nextCard(): Promise<Post>;
  deliver(userId: string, text: string, channel?: string): Promise<void>;
}

/** Yields to the event loop until `done()` holds, a bounded number of times — never a sleep. */
export async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) {
    await new Promise<void>((r) => setImmediate(r));
  }
  if (!done()) throw new Error("condition never became true");
}

export function refusals(h: Harness): { reason: string; detail: string; channelId: string }[] {
  return h.audits
    .filter((a) => a.actionType === "chatops.refusal")
    .map((a) => JSON.parse(a.actionJson) as { reason: string; detail: string; channelId: string });
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupChatopsBootCoverageTests() {
  let db: Database;

  // Bun 1.3 never fires a test's timeout while the event loop is otherwise idle, so a regression that
  // leaves a delivery awaiting an approval nobody gives would hang the WHOLE run instead of failing
  // this test. A no-op interval keeps the loop alive so the per-test timeout can fire.
  let keepAlive: ReturnType<typeof setInterval> | undefined;

  beforeEach(() => {
    keepAlive = setInterval(() => {}, 1_000);
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  });

  afterEach(() => {
    clearInterval(keepAlive);
    db.close();
  });

  let activitySeq = 0;

  async function bootTeams(
    overrides: Partial<ChatopsBootDeps> & { channels?: Record<string, ChatopsChannelBinding> } = {},
  ): Promise<Harness> {
    const posts: Post[] = [];
    const audits: Harness["audits"] = [];
    const dispatched: PlannedAction[] = [];
    const logs: string[] = [];
    const scim = new Map<string, ScimMatch>([
      [
        "bob@acme.com",
        { externalId: "ext-bob", email: "bob@acme.com", active: true, issuer: "idp" },
      ],
      [
        "alice@acme.com",
        { externalId: "ext-alice", email: "alice@acme.com", active: true, issuer: "idp" },
      ],
    ]);
    const emails = new Map<string, string>([
      ["T_BOB", "bob@acme.com"],
      ["T_ALICE", "alice@acme.com"],
    ]);
    let cardWaiter: ((p: Post) => void) | undefined;

    const runTool: RunChatopsTool = (platform, toolId, args) => {
      if (toolId === "teams_user_info") {
        const email = emails.get((args as { userId: string }).userId);
        return Promise.resolve(email === undefined ? {} : { mail: email });
      }
      if (toolId === "teams_chat_post" || toolId === "slack_chat_post") {
        const a = args as { conversationId?: string; channel?: string; text: string };
        const post = { platform, channel: a.conversationId ?? a.channel ?? "", text: a.text };
        posts.push(post);
        if (post.text.includes("Approval needed") && cardWaiter !== undefined) {
          const w = cardWaiter;
          cardWaiter = undefined;
          w(post);
        }
        return Promise.resolve({ ok: true });
      }
      throw new Error(`unexpected tool ${toolId}`);
    };

    const { channels, ...depOverrides } = overrides;
    const deps: ChatopsBootDeps = {
      cfg: {
        enabled: true,
        slackEnabled: false,
        teamsEnabled: true,
        botVaultEntry: "chatops-bot",
        identityCacheTtlSeconds: 900,
        teamsBotAppId: "bot-app",
      },
      policyGate: { enforced: () => policyWith(channels ?? DEFAULT_CHANNELS) },
      identity: {
        findScimByEmail: (email) => scim.get(email),
        isOperatorValid: () => true,
      },
      runTool,
      db,
      vault: new FakeVault(),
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
          dispatched.push(action);
          return Promise.resolve({ rolledBack: true });
        },
      },
      egressSink: { append: () => {} },
      validateTeamsJwt: () => Promise.resolve(true),
      log: (m) => logs.push(m),
      ...depOverrides,
    };
    const boot = await buildChatopsBoot(deps);
    await boot.service.start();
    return {
      boot,
      posts,
      audits,
      dispatched,
      logs,
      scim,
      emails,
      nextCard: () =>
        new Promise<Post>((resolve) => {
          cardWaiter = resolve;
        }),
      deliver: async (userId, text, channel = CHANNEL) => {
        const surface = boot.teamsSurface;
        if (surface === undefined) throw new Error("teams surface not wired");
        activitySeq += 1;
        await surface.onActivity({
          type: "message",
          id: `act-${activitySeq}`,
          serviceUrl: "https://smba.example/emea/",
          from: { id: userId },
          conversation: { id: channel },
          text,
        });
      },
    };
  }

  return {
    get db() {
      return db;
    },
    bootTeams,
  };
}
