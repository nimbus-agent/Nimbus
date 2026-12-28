import { describe, expect, it } from "bun:test";
import { makeInMemoryVault } from "../../test/helpers/in-memory-vault.ts";
import type { ChatopsAgentInvokerDeps } from "../agent-runs/agent-chatops-invoke.ts";
import {
  createWatcherChatNotifier,
  type WatcherNoticePoster,
} from "../automation/watcher-chat-notifier.ts";
import { DEFAULT_ONCALL_PUSH_CONFIG } from "../config/oncall-push-toml.ts";
import { DEFAULT_WATCHER_CHATOPS_CONFIG } from "../config/watcher-chatops-toml.ts";
import { loadOrCreateFederationIdentity } from "../federation/federation-identity.ts";
import { LocalIndex } from "../index/local-index.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import type { ChatopsPoster } from "../oncall-push/push-sinks.ts";
import { AgentLatencyRecorder } from "../telemetry/agent-latency.ts";
import {
  bootChatopsAgentInvoker,
  settleOncallPushChatops,
  settleWatcherChatops,
} from "./assemble.ts";
import { setupAssembleTests } from "./testing/assemble.test-helpers.ts";

setupAssembleTests();

// FIX 1 (whole-branch review of dev/asaf/chatops-agent-intent): `bootChatopsAgentInvoker` is the
// exact call `assemblePlatformServices` makes to bind the ChatOps `agents.*` invoker. Before the
// fix that binding happened in `gateway-main.ts`, AFTER `assemblePlatformServices` had already
// returned — a point with no federation-identity field to read at all — so the invoker was always
// bound with no `selfIdentity`, and every chat-reachable `federatedAgentBase` agent (`ghost`,
// `conflicts`, `huddle`, `janitor`) fanned out to peers with a zero keypair. This test targets the
// NEW call site directly rather than a full federated dispatch (which needs a paired peer to show
// any observable difference) or `mock.module` (house style here is DI): `buildInvoker` is real
// production DI on `bootChatopsAgentInvoker`, so the test captures exactly the deps object the
// real `buildChatopsAgentInvoker` would receive, with no test double standing in for production
// code.
describe("bootChatopsAgentInvoker (FIX 1: selfIdentity reaches the ChatOps agent invoker)", () => {
  it("passes the real federation selfIdentity through to buildChatopsAgentInvoker's deps", async () => {
    const db = openMigratedMemoryDb();
    try {
      const localIndex = new LocalIndex(db);
      const vault = makeInMemoryVault();
      const identity = await loadOrCreateFederationIdentity(vault);

      let captured: ChatopsAgentInvokerDeps | undefined;
      let bound: unknown;
      bootChatopsAgentInvoker({
        chatopsBoot: {
          bindAgentInvoker: (fn) => {
            bound = fn;
          },
        },
        db,
        localIndex,
        configDir: "unused-in-this-test",
        selfIdentity: identity,
        llmRouter: undefined,
        buildInvoker: (deps) => {
          captured = deps;
          return () => Promise.resolve({ ok: false, detail: "stub" });
        },
      });

      expect(bound).toBeDefined();
      expect(captured).toBeDefined();
      // The failure mode this test pins: `selfIdentity` silently absent/undefined even though a
      // real identity was supplied — exactly what the old gateway-main.ts call site produced,
      // since it had no federation-identity field to read.
      expect(captured?.selfIdentity).toBeDefined();
      expect(captured?.selfIdentity).toEqual(identity);
    } finally {
      db.close();
    }
  });

  it("forwards the process agent-latency recorder to the ChatOps invoker (telemetry)", () => {
    const db = openMigratedMemoryDb();
    try {
      const recorder = new AgentLatencyRecorder();
      let captured: ChatopsAgentInvokerDeps | undefined;
      bootChatopsAgentInvoker({
        chatopsBoot: { bindAgentInvoker: () => {} },
        db,
        localIndex: new LocalIndex(db),
        configDir: "unused-in-this-test",
        selfIdentity: undefined,
        llmRouter: undefined,
        agentLatencyRecorder: recorder,
        buildInvoker: (deps) => {
          captured = deps;
          return () => Promise.resolve({ ok: false, detail: "stub" });
        },
      });
      expect(captured?.agentLatencyRecorder).toBe(recorder);
    } finally {
      db.close();
    }
  });

  it("omits selfIdentity (rather than passing a fabricated one) when federation is not booted", () => {
    const db = openMigratedMemoryDb();
    try {
      const localIndex = new LocalIndex(db);
      let captured: ChatopsAgentInvokerDeps | undefined;
      bootChatopsAgentInvoker({
        chatopsBoot: { bindAgentInvoker: () => {} },
        db,
        localIndex,
        configDir: "unused-in-this-test",
        selfIdentity: undefined,
        llmRouter: undefined,
        buildInvoker: (deps) => {
          captured = deps;
          return () => Promise.resolve({ ok: false, detail: "stub" });
        },
      });
      expect(captured).toBeDefined();
      expect(captured?.selfIdentity).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("does nothing when chatopsBoot is undefined (ChatOps not enabled)", () => {
    const db = openMigratedMemoryDb();
    try {
      const localIndex = new LocalIndex(db);
      let buildCalled = false;
      expect(() =>
        bootChatopsAgentInvoker({
          chatopsBoot: undefined,
          db,
          localIndex,
          configDir: "unused-in-this-test",
          selfIdentity: undefined,
          llmRouter: undefined,
          buildInvoker: () => {
            buildCalled = true;
            return () => Promise.resolve({ ok: false, detail: "stub" });
          },
        }),
      ).not.toThrow();
      expect(buildCalled).toBe(false);
    } finally {
      db.close();
    }
  });
});

// Task 11: the one `http:` exception source for `POST /v1/items/fetch`. Unit-tested directly
// against a fake Vault — the property under test (return the parsed `.origin`, never the raw
// secret; fail closed on anything but `http:`) is orthogonal to the full gateway boot above.
describe("settleOncallPushChatops (design: 2026-10-02-oncall-push-chatops-design.md § 4 boot race)", () => {
  it("binds a poster that posts to the CONFIGURED namespace when ChatOps booted", async () => {
    const settled: Array<ChatopsPoster | undefined> = [];
    const calls: Array<[string, string]> = [];
    settleOncallPushChatops(
      {
        config: { ...DEFAULT_ONCALL_PUSH_CONFIG, chatopsNamespace: "project:pay" },
        settleChatopsPoster: (p) => void settled.push(p),
      },
      {
        postPushedBrief: async (ns, text) => {
          calls.push([ns, text]);
          return 1;
        },
      },
    );
    expect(settled).toHaveLength(1);
    expect(await settled[0]?.("hi")).toBe(1);
    expect(calls).toEqual([["project:pay", "hi"]]);
  });

  it("settles with undefined when ChatOps did not boot, so held runs are released", () => {
    const settled: Array<ChatopsPoster | undefined> = [];
    settleOncallPushChatops(
      { config: DEFAULT_ONCALL_PUSH_CONFIG, settleChatopsPoster: (p) => void settled.push(p) },
      undefined,
    );
    expect(settled).toEqual([undefined]);
  });
});

describe("settleWatcherChatops (I23: the poster is bound to the CONFIG namespace)", () => {
  it("is a clean no-op when the notifier is off or this is a demo gateway", () => {
    expect(() =>
      settleWatcherChatops(undefined, {
        postWatcherNotice: async () => 1,
        postWatcherNoticePinned: async () => 1,
      }),
    ).not.toThrow();
    expect(() => settleWatcherChatops(undefined, undefined)).not.toThrow();
  });

  it("settles with undefined when ChatOps did not boot", () => {
    const settled: Array<WatcherNoticePoster | undefined> = [];
    settleWatcherChatops(
      {
        destination: { kind: "namespace", namespace: "project:pay" },
        settle: (p) => void settled.push(p),
      },
      undefined,
    );
    expect(settled).toEqual([undefined]);
  });

  it("binds a poster that posts the text to the CONFIG namespace only", async () => {
    const settled: Array<WatcherNoticePoster | undefined> = [];
    const calls: unknown[][] = [];
    settleWatcherChatops(
      {
        destination: { kind: "namespace", namespace: "project:pay" },
        settle: (p) => void settled.push(p),
      },
      {
        postWatcherNotice: async (...args: [string, string]) => {
          calls.push(args);
          return 2;
        },
        postWatcherNoticePinned: async () => 0,
      },
    );
    expect(settled).toHaveLength(1);
    expect(await settled[0]?.("hello")).toBe(2);
    expect(calls).toEqual([["project:pay", "hello"]]);
  });

  it("a pinned destination binds a poster that passes the TEXT ONLY to postWatcherNoticePinned", async () => {
    const settled: Array<WatcherNoticePoster | undefined> = [];
    const pinnedCalls: unknown[][] = [];
    const nsCalls: unknown[][] = [];
    settleWatcherChatops(
      { destination: { kind: "pinned" }, settle: (p) => void settled.push(p) },
      {
        postWatcherNotice: async (...args: [string, string]) => {
          nsCalls.push(args);
          return 2;
        },
        postWatcherNoticePinned: async (...args: [string]) => {
          pinnedCalls.push(args);
          return 1;
        },
      },
    );
    expect(await settled[0]?.("hello")).toBe(1);
    expect(pinnedCalls).toEqual([["hello"]]);
    expect(nsCalls).toEqual([]);
  });

  it("a second settle throws (the real notifier is settled once)", () => {
    const n = createWatcherChatNotifier({
      config: {
        ...DEFAULT_WATCHER_CHATOPS_CONFIG,
        enabled: true,
        namespace: "project:pay",
        watchers: ["*"],
      },
      demo: false,
      onFailure: () => {},
      warn: () => {},
    });
    const boot = { postWatcherNotice: async () => 1, postWatcherNoticePinned: async () => 1 };
    settleWatcherChatops(n, boot);
    expect(() => settleWatcherChatops(n, boot)).toThrow();
  });
});
