import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildChatopsAgentInvoker } from "../agent-runs/agent-chatops-invoke.ts";
import { listEgress } from "../egress/egress-verify.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import type { EnforcedPolicy } from "../policy/policy-gate.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  buildChatopsBoot,
  CHATOPS_AGENT_BRIEF_MAX_BYTES,
  CHATOPS_GLOSSARY_LIST_LIMIT_MAX,
  type ChatopsBootDeps,
} from "./chatops-boot.ts";
import type { RunChatopsTool } from "./chatops-tool-runner.ts";
import type { SocketLike } from "./transport/slack-socket-adapter.ts";

/**
 * Task 9: the end-to-end seam. Everything above stops at a hand-built `IntentRouter` and
 * deliberately passes an empty `permittedAgents` (see the comment on `buildHarness` above) — it
 * proves the read/write intents compose, not that an `agent <name> ...` command reaches a real
 * agent through the REAL production boot wiring (`buildChatopsBoot`'s `routerFor`). A unit test on
 * each side of that seam already existed and stayed green while the seam itself was two
 * placeholder `new Set()`s — this section drives a message through `buildChatopsBoot` itself, with
 * `EXTERNAL_AGENT_NAMES` wired for real and `bindAgentInvoker` bound to the real
 * `buildChatopsAgentInvoker`, so a regression that reintroduces either placeholder fails here even
 * if `intent-router.test.ts` and `agent-chatops-invoke.test.ts` both stay green.
 */

/** Minimal in-memory NimbusVault — mirrors `chatops-boot.test.ts`'s `FakeVault`. Only `get`/`set`
 *  are exercised by `ensureChannelSalt`. */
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

/** Minimal fake Slack Socket Mode transport — mirrors `chatops-boot.test.ts`'s `FakeSocket`. */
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

function e2eMention(channel: string, user: string, text: string, ts: string): unknown {
  return {
    type: "events_api",
    envelope_id: `env-${ts}`,
    payload: { event: { type: "app_mention", channel, user, text, ts } },
  };
}

async function e2eUntil(cond: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("e2eUntil: timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function e2eEnforcedPolicy(): EnforcedPolicy {
  return {
    retentionDays: 30,
    retentionMinDays: 0,
    hitlRequired: new Set<string>(),
    quorum: new Map(),
    capabilitiesDisabled: new Set(),
    chatops: {
      channels: new Map([
        ["C0", { namespace: "project:pay", unmapped: "refuse" as const, notify: [] }],
      ]),
      ownership: new Map([["*", "oncall@acme.com"]]),
    },
  };
}

describe("ChatOps end-to-end: real buildChatopsBoot wires an agent command through", () => {
  let db: Database;
  let socket: FakeSocket;
  let posts: { channel: string; text: string }[];

  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    socket = new FakeSocket();
    posts = [];
  });
  afterEach(() => {
    db.close();
  });

  /**
   * The real production boot graph (`buildChatopsBoot`), not a hand-built `IntentRouter`. `llm`
   * is documentation-only here: `ChatopsBootDeps` carries no LLM concept at all, so "no LLM
   * configured" is entirely a property of the invoker each test binds afterward
   * (`buildChatopsAgentInvoker({ router: undefined, ... })`) — this parameter exists only so a
   * reader of the test below sees the intent stated, not inferred.
   */
  async function bootForTest(opts: {
    readonly db: Database;
    readonly llm?: "none";
  }): Promise<Awaited<ReturnType<typeof buildChatopsBoot>>> {
    const runTool: RunChatopsTool = (_platform, toolId, args) => {
      if (toolId === "slack_socket_open") return Promise.resolve({ url: "wss://fake" });
      if (toolId === "slack_user_info") {
        const user = (args as { user: string }).user;
        return Promise.resolve(
          user === "U_BOB"
            ? { user: { profile: { email: "bob@acme.com" } } }
            : { user: { profile: {} } },
        );
      }
      if (toolId === "slack_chat_post") {
        const a = args as { channel: string; text: string };
        posts.push({ channel: a.channel, text: a.text });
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
      policyGate: { enforced: e2eEnforcedPolicy },
      identity: {
        findScimByEmail: (email) =>
          email === "bob@acme.com"
            ? { externalId: "ext-bob", email, active: true, issuer: "idp" }
            : undefined,
        isOperatorValid: () => true,
      },
      runTool,
      db: opts.db,
      vault: new FakeVault(),
      audit: { recordAudit: () => {} },
      dispatcher: { dispatch: () => Promise.resolve({ rolledBack: true }) },
      egressSink: { append: () => {} },
      socketFactory: () => socket,
      log: () => {},
    };

    const boot = await buildChatopsBoot(deps);
    await boot.service.start();
    return boot;
  }

  async function deliverMessage(
    boot: Awaited<ReturnType<typeof buildChatopsBoot>>,
    text: string,
  ): Promise<void> {
    void boot; // the message reaches the boot's router via the shared fake socket, not a direct call
    socket.emit(e2eMention("C0", "U_BOB", text, `${Date.now()}`));
    await e2eUntil(() => posts.length > 0);
  }

  function postedText(): string | undefined {
    return posts.at(-1)?.text;
  }

  test("end to end: a channel message runs an agent, posts a brief, and ledgers ONE row", async () => {
    const boot = await bootForTest({ db });
    boot.bindAgentInvoker(buildChatopsAgentInvoker({ db, router: undefined }));

    await deliverMessage(boot, "@nimbus agent glossary term=SLO");
    expect(postedText()).toContain("## Gaps");

    // Read the ledger only after the transport is stopped, not the instant the first post lands.
    // `deliverMessage` resolves as soon as `posts.length > 0`, i.e. right after the (structurally
    // only possible) post — a second, errant post landing microtasks later would still be missed
    // by a read at that exact moment. Only one post is reachable today (the `agent` branch calls
    // `reply` exactly once), so this is a belt-and-suspenders read, not a fix for an observed race
    // — but it is the actual property "NOT two" claims, so it must be checked past the point where
    // a stray second post could still be in flight, not merely past the first.
    await boot.service.stop();

    expect(posts).toHaveLength(1); // still the only post: the ledger and the wire agree
    const rows = listEgress(db, { limit: 10 });
    // ONE row, from PR 1's post appender. NOT two: the invoker deliberately appends nothing.
    expect(rows).toHaveLength(1);
    expect(rows[0]?.method).toBe("chatops.agentBrief");
  });

  test("the brief posts on a gateway with no LLM configured", async () => {
    const boot = await bootForTest({ db, llm: "none" });
    boot.bindAgentInvoker(buildChatopsAgentInvoker({ db, router: undefined }));

    await deliverMessage(boot, "@nimbus agent glossary term=SLO");

    expect(postedText()).toContain("## Gaps");

    await boot.service.stop();
  });

  test("an over-cap brief is truncated at the boot seam's CHATOPS_AGENT_BRIEF_MAX_BYTES, and ## Gaps survives", async () => {
    const boot = await bootForTest({ db });
    // A controlled fake invoker, not `buildChatopsAgentInvoker` — this test pins truncation AT
    // THE BOOT WIRING (the `routerFor`/`runAgent` seam that calls `truncateBrief`), which is
    // orthogonal to whether a real agent dispatch produced the markdown. `agent-chatops-invoke.ts`
    // and `brief-truncate.ts` each already have their own unit tests; this is the one place that
    // proves the two are actually WIRED TOGETHER, through the real `buildChatopsBoot` → `routerFor`
    // → `IntentRouter` path, at the real exported cap rather than a value re-typed into the test.
    const oversized = `# Glossary\n\n## Findings\n\n${"x".repeat(CHATOPS_AGENT_BRIEF_MAX_BYTES * 2)}\n\n## Gaps\n\n- category: coverage\n`;
    expect(Buffer.byteLength(oversized, "utf8")).toBeGreaterThan(CHATOPS_AGENT_BRIEF_MAX_BYTES);
    boot.bindAgentInvoker(() => Promise.resolve({ ok: true, markdown: oversized }));

    await deliverMessage(boot, "@nimbus agent glossary term=SLO");
    await boot.service.stop();

    const text = postedText();
    expect(text).toBeDefined();
    // The disclosure survives (I31) even though it sits at the very end of an oversized body.
    expect(text).toContain("## Gaps");
    expect(text).toContain("category: coverage");
    // Actually truncated, not merely under some unrelated cap: the original never fits, and the
    // posted text does (plus a little headroom for the truncation notice itself).
    expect(Buffer.byteLength(text ?? "", "utf8")).toBeLessThan(
      Buffer.byteLength(oversized, "utf8"),
    );
    expect(Buffer.byteLength(text ?? "", "utf8")).toBeLessThanOrEqual(
      CHATOPS_AGENT_BRIEF_MAX_BYTES + 200,
    );
    expect(text).toContain("truncated");
  });

  // FIX 2 (whole-branch review): the chat surface clamps an over-large `limit` BEFORE dispatch,
  // through the real `buildChatopsBoot` → `routerFor` → `IntentRouter` → `runAgent` path — the
  // same seam the truncation test above proves, for the other half of FIX 2.
  test("FIX 2: agent glossary limit=<huge> is clamped to CHATOPS_GLOSSARY_LIST_LIMIT_MAX before the invoker ever sees it", async () => {
    const boot = await bootForTest({ db });
    let capturedParams: unknown;
    boot.bindAgentInvoker((_agent, params) => {
      capturedParams = params;
      return Promise.resolve({ ok: true, markdown: "# Glossary\n\n## Gaps\n\n- none\n" });
    });

    await deliverMessage(boot, "@nimbus agent glossary limit=5000");
    await boot.service.stop();

    expect(capturedParams).toMatchObject({ limit: CHATOPS_GLOSSARY_LIST_LIMIT_MAX });
  });

  test("FIX 2: agent glossary limit=<small> is passed through unchanged — the clamp only narrows, never widens", async () => {
    const boot = await bootForTest({ db });
    let capturedParams: unknown;
    boot.bindAgentInvoker((_agent, params) => {
      capturedParams = params;
      return Promise.resolve({ ok: true, markdown: "# Glossary\n\n## Gaps\n\n- none\n" });
    });

    await deliverMessage(boot, "@nimbus agent glossary limit=3");
    await boot.service.stop();

    expect(capturedParams).toMatchObject({ limit: 3 });
  });
});
