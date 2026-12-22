import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import type { PlannedAction } from "../../engine/types.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import type { EnforcedPolicy } from "../../policy/policy-gate.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { buildChatopsBoot, type ChatopsBootDeps } from "../chatops-boot.ts";
import type { RunChatopsTool } from "../chatops-tool-runner.ts";
import type { SocketLike } from "../transport/slack-socket-adapter.ts";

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
    throw new Error("unused");
  }
  listKeys(_prefix?: string): Promise<string[]> {
    throw new Error("unused");
  }
}

export const EMAILS: Record<string, string> = {
  U_BOB: "bob@acme.com",
  U_ALICE: "alice@acme.com",
  U_CAROL: "carol@acme.com",
  "29:alice": "alice@acme.com",
  "29:bob": "bob@acme.com",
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
  "carol@acme.com": {
    externalId: "ext-carol",
    email: "carol@acme.com",
    active: true,
    issuer: "idp",
  },
};

export const POLICY: EnforcedPolicy = {
  retentionDays: 30,
  retentionMinDays: 0,
  hitlRequired: new Set<string>(),
  quorum: new Map(),
  capabilitiesDisabled: new Set(),
  chatops: {
    channels: new Map([
      ["C0", { namespace: "project:pay", unmapped: "refuse" as const, notify: [] }],
      ["19:conv", { namespace: "project:pay", unmapped: "refuse" as const, notify: [] }],
    ]),
    ownership: new Map([["payment-service", "alice@acme.com"]]),
  },
};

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

export async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const WAVE4 =
  "@nimbus run github.pr.merge service=payment-service owner=acme repo=api pullNumber=42";

export interface Post {
  platform: string;
  channel: string;
  text: string;
  blocks?: unknown;
  attachments?: unknown;
}

export interface Harness {
  socket: FakeSocket;
  posts: Post[];
  opens: { trigger_id: string; view: Record<string, unknown> }[];
  dispatched: PlannedAction[];
  audits: { actionType: string; hitlStatus: string; actionJson: string }[];
  errors: { fields: Record<string, unknown>; msg: string }[];
  boot: Awaited<ReturnType<typeof buildChatopsBoot>>;
  /** Make the next `slack_views_open` call throw this. */
  failOpenWith: { error?: Error };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupChatopsBootConfirmTests() {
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

  async function harness(opts: { teams?: boolean; overrides?: Partial<ChatopsBootDeps> } = {}) {
    const socket = new FakeSocket();
    const posts: Post[] = [];
    const opens: Harness["opens"] = [];
    const dispatched: PlannedAction[] = [];
    const audits: Harness["audits"] = [];
    const errors: Harness["errors"] = [];
    const failOpenWith: Harness["failOpenWith"] = {};
    const runTool: RunChatopsTool = (platform, toolId, args) => {
      if (toolId === "slack_socket_open") return Promise.resolve({ url: "wss://fake" });
      if (toolId === "slack_user_info") {
        const email = EMAILS[(args as { user: string }).user];
        return Promise.resolve(
          email === undefined ? { user: {} } : { user: { profile: { email } } },
        );
      }
      if (toolId === "teams_user_info") {
        const email = EMAILS[(args as { userId: string }).userId];
        return Promise.resolve(email === undefined ? {} : { mail: email });
      }
      if (toolId === "slack_chat_post" || toolId === "teams_chat_post") {
        const a = args as Record<string, unknown>;
        posts.push({
          platform,
          channel: String(a["channel"] ?? a["conversationId"]),
          text: String(a["text"]),
          ...(a["blocks"] === undefined ? {} : { blocks: a["blocks"] }),
          ...(a["attachments"] === undefined ? {} : { attachments: a["attachments"] }),
        });
        return Promise.resolve({ ok: true });
      }
      if (toolId === "slack_views_open") {
        if (failOpenWith.error !== undefined) return Promise.reject(failOpenWith.error);
        opens.push(args as Harness["opens"][number]);
        return Promise.resolve({ ok: true });
      }
      throw new Error(`unexpected tool ${toolId}`);
    };
    const deps: ChatopsBootDeps = {
      cfg: {
        enabled: true,
        slackEnabled: opts.teams !== true,
        teamsEnabled: opts.teams === true,
        botVaultEntry: "chatops-bot",
        identityCacheTtlSeconds: 900,
        teamsBotAppId: opts.teams === true ? "app-1" : "",
      },
      policyGate: { enforced: () => POLICY },
      identity: { findScimByEmail: (e) => SCIM[e], isOperatorValid: () => true },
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
          dispatched.push(action);
          return Promise.resolve({ rolledBack: true });
        },
      },
      egressSink: { append: () => {} },
      socketFactory: () => socket,
      validateTeamsJwt: () => Promise.resolve(true),
      log: () => {},
      logError: (fields, msg) => errors.push({ fields, msg }),
      ...opts.overrides,
    };
    const boot = await buildChatopsBoot(deps);
    return { socket, posts, opens, dispatched, audits, errors, boot, failOpenWith } as Harness;
  }

  return {
    get db() {
      return db;
    },
    harness,
  };
}
