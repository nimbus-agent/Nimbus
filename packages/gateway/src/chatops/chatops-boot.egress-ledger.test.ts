import { describe, expect, test } from "bun:test";
import { listEgress } from "../egress/egress-verify.ts";
import type { RunChatopsTool } from "./chatops-tool-runner.ts";
import {
  enforcedWith,
  mention,
  setupChatopsBootTests,
  until,
} from "./testing/chatops-boot.test-helpers.ts";

const fixture = setupChatopsBootTests();
const { buildHarness } = fixture;

describe("buildChatopsBoot — full production graph", () => {
  test("slack socket open with no url → fail-closed throw (never connects to a bogus endpoint)", async () => {
    // The slack transport's `openSocket` unwraps `slack_socket_open`; an empty url is rejected so
    // the adapter never opens a socket to a bogus endpoint.
    const h = await buildHarness({
      runTool: ((platform, toolId) => {
        if (toolId === "slack_socket_open") return Promise.resolve({ url: "" });
        throw new Error(`unexpected tool ${toolId} (${platform})`);
      }) as RunChatopsTool,
    });
    await expect(h.boot.service.start()).rejects.toThrow(/returned no socket url/);
    await h.boot.service.stop();
  });

  test("rpcCtx start/stop drive the underlying service lifecycle", async () => {
    const h = await buildHarness();
    await h.boot.rpcCtx.start();
    expect(h.boot.rpcCtx.status().platforms.map((p) => p.name)).toEqual(["slack"]);
    await h.boot.rpcCtx.stop();
    // After stop the slack socket adapter reports disconnected.
    expect(h.boot.rpcCtx.status().platforms[0]?.connected).toBe(false);
  });

  test("I29 fix 3: a chatops-approved dispatch appends a real egress row, not a silent NULL sink", async () => {
    // ChatopsBootDeps.egressSink is now REQUIRED (dropped the `?? NULL_EGRESS_SINK` default) —
    // this proves the executor actually calls the sink it was handed, wired into a real dispatch.
    const h = await buildHarness();
    h.boot.bindLocalConsent(() =>
      Promise.resolve({ approved: true, answerSource: "human" as const }),
    );
    await h.boot.service.start();
    h.socket.emit(
      mention("C0", "U_BOB", "@nimbus run deployment.rollback service=payment-service", "31b"),
    );
    await until(() => h.posts.some((p) => p.text.includes("Approval needed")));
    h.socket.emit(mention("C0", "U_BOB", "@nimbus approve", "32b"));
    await until(() => h.dispatched.length === 1);
    expect(h.egressEntries).toHaveLength(1);
    expect(h.egressEntries[0]?.method).toBe("deployment.rollback");
    expect(h.egressEntries[0]?.resultStatus).toBe("authorized");
    // The actual I29 guarantee is ORDER, not just that both happened: append-before-dispatch.
    // Waiting on `h.dispatched.length === 1` alone (as the old version of this test did) passes
    // whether the append happened before OR after the dispatch — it can't detect a regression that
    // calls `dispatcher.dispatch()` before `egressSink.append()`. A single shared, order-preserving
    // log can: it must read exactly `["egress", "dispatch"]`, never the reverse.
    expect(h.order).toEqual(["egress", "dispatch"]);
    await h.boot.service.stop();
  });

  test("a reply through the booted chatops posts AND ledgers exactly one row", async () => {
    // Task 4: every outbound post now goes through `buildLedgeredChatPosts` (I29 `chatops`
    // class) rather than the raw connector post directly — a reply that previously left no
    // trace in the egress ledger now appends exactly one row before it posts.
    const h = await buildHarness();
    await h.boot.replyTo({ kind: "originating", platform: "slack", channelId: "C1" }, "hi");

    // The post half: exactly one post, to the expected channel — proved directly rather than
    // only indirectly via the harness's runTool throwing on an unexpected tool id.
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]?.channel).toBe("C1");

    // The ledger half.
    const rows = listEgress(fixture.db, { limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sourceType).toBe("chatops");
    expect(rows[0]?.method).toBe("chatops.reply");
  });

  test("postPushedBrief posts to the namespace's notify channels and ledgers chatops.pushedBrief", async () => {
    const h = await buildHarness();
    expect(await h.boot.postPushedBrief("project:pay", "P1 · svc — title")).toBe(1);
    expect(h.posts.map((p) => p.channel)).toEqual(["C_ALERT"]);
    const rows = listEgress(fixture.db, { limit: 10 });
    expect(rows.map((r) => r.method)).toEqual(["chatops.pushedBrief"]);
  });

  test("postPushedBrief to a namespace with no notify channels posts nothing, ledgers nothing, resolves 0", async () => {
    const h = await buildHarness();
    expect(await h.boot.postPushedBrief("project:none", "x")).toBe(0);
    expect(h.posts).toHaveLength(0);
    expect(listEgress(fixture.db, { limit: 10 })).toHaveLength(0);
  });

  test("I23 (f): postWatcherNotice sends a namespaceNotify target as slack to exactly the policy notify channels, ledgered as chatops.watcherNotice", async () => {
    const h = await buildHarness({
      policyGate: {
        enforced: () =>
          enforcedWith({
            C0: { namespace: "project:pay", unmapped: "refuse", notify: ["C_ONE", "C_TWO"] },
            C9: { namespace: "project:other", unmapped: "refuse", notify: ["C_OTHER"] },
          }),
      },
    });
    expect(await h.boot.postWatcherNotice("project:pay", "Nimbus watcher notice")).toBe(2);
    expect(h.posts.map((p) => [p.platform, p.channel])).toEqual([
      ["slack", "C_ONE"],
      ["slack", "C_TWO"],
    ]);
    const rows = listEgress(fixture.db, { limit: 10 });
    expect(rows.map((r) => r.method)).toEqual(["chatops.watcherNotice", "chatops.watcherNotice"]);
    expect(rows.every((r) => r.sourceType === "chatops")).toBe(true);
  });

  test("I23 (f): postWatcherNotice to a namespace with no binding posts nothing, ledgers nothing, resolves 0", async () => {
    const h = await buildHarness();
    expect(await h.boot.postWatcherNotice("project:none", "x")).toBe(0);
    expect(h.posts).toHaveLength(0);
    expect(listEgress(fixture.db, { limit: 10 })).toHaveLength(0);
  });

  test("I23 (f): a Slack-disabled ChatOps (Teams only) posts no namespace watcher notice and writes no egress row", async () => {
    const h = await buildHarness({
      cfg: {
        enabled: true,
        slackEnabled: false,
        teamsEnabled: true,
        botVaultEntry: "chatops-bot",
        identityCacheTtlSeconds: 900,
        teamsBotAppId: "app",
      },
      policyGate: {
        enforced: () =>
          enforcedWith({ C0: { namespace: "project:pay", unmapped: "refuse", notify: ["C_ONE"] } }),
      },
    });
    expect(await h.boot.postWatcherNotice("project:pay", "x")).toBe(0);
    expect(h.posts).toHaveLength(0);
    expect(listEgress(fixture.db, { limit: 10 })).toHaveLength(0);
  });
});
