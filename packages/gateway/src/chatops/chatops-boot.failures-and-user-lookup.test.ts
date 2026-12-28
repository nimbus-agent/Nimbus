import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import type { PlannedAction } from "../engine/types.ts";
import { buildChatopsBoot } from "./chatops-boot.ts";
import type { RunChatopsTool } from "./chatops-tool-runner.ts";
import {
  enforcedWith,
  FakeSocket,
  type Harness,
  mention,
  SLACK_EMAILS,
  setupChatopsBootTests,
  until,
} from "./testing/chatops-boot.test-helpers.ts";

const fixture = setupChatopsBootTests();
const { buildHarness } = fixture;

describe("buildChatopsBoot — full production graph", () => {
  test("identity disabled (no identity dep) → isOperatorValid fallback is false (?? false)", async () => {
    // With `identity` absent the mapper resolves everyone unmapped AND the executor's
    // isOperatorValid seam returns the `?? false` fallback — a write can never be honored.
    // `identity` is omitted entirely (exactOptionalPropertyTypes forbids an explicit `undefined`).
    const socket = new FakeSocket();
    const dispatched: PlannedAction[] = [];
    const audits: Harness["audits"] = [];
    const runTool: RunChatopsTool = (_p, toolId, args) => {
      if (toolId === "slack_socket_open") return Promise.resolve({ url: "wss://fake" });
      if (toolId === "slack_user_info") {
        const user = (args as { user: string }).user;
        const email = SLACK_EMAILS[user];
        return Promise.resolve(
          email === undefined ? { user: {} } : { user: { profile: { email } } },
        );
      }
      if (toolId === "slack_chat_post") return Promise.resolve({ ok: true });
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
      runTool,
      db: fixture.db,
      vault: fixture.vault,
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
          return Promise.resolve({});
        },
      },
      egressSink: NULL_EGRESS_SINK,
      socketFactory: () => socket,
      log: () => {},
    });
    boot.bindAskEngine((q, ns) => Promise.resolve(`[${ns}] ${q}`));
    await boot.service.start();
    socket.emit(
      mention("C0", "U_BOB", "@nimbus run deployment.rollback service=payment-service", "33"),
    );
    // Unmapped requester under refuse mode → refusal, never a card / dispatch.
    await until(() => audits.some((a) => a.actionType === "chatops.refusal"));
    expect(dispatched).toHaveLength(0);
    await boot.service.stop();
  });

  test("user lookup throw is caught + logged → user treated as unmapped (line 169)", async () => {
    const logs: string[] = [];
    const h = await buildHarness({
      log: (m) => logs.push(m),
      runTool: ((_p, toolId) => {
        if (toolId === "slack_socket_open") return Promise.resolve({ url: "wss://fake" });
        if (toolId === "slack_user_info") return Promise.reject(new Error("rate limited"));
        if (toolId === "slack_chat_post") return Promise.resolve({ ok: true });
        throw new Error(`unexpected ${toolId}`);
      }) as RunChatopsTool,
    });
    await h.boot.service.start();
    h.socket.emit(mention("C0", "U_BOB", "@nimbus who is on call?", "34"));
    await until(() => logs.some((l) => l.includes("user lookup failed")));
    expect(logs.some((l) => l.includes("rate limited"))).toBe(true);
    await h.boot.service.stop();
  });

  test("user lookup returns a non-JSON content envelope → unwrap falls back to raw text (line 77)", async () => {
    // unwrapToolResult tries JSON.parse(textBlock.text); a non-JSON text body hits the catch and
    // returns the raw string, which emailFromUserInfo then reads as a non-object → unmapped.
    const h = await buildHarness({
      runTool: ((_p, toolId) => {
        if (toolId === "slack_socket_open") return Promise.resolve({ url: "wss://fake" });
        if (toolId === "slack_user_info") {
          return Promise.resolve({ content: [{ text: "this is not json" }] });
        }
        if (toolId === "slack_chat_post") return Promise.resolve({ ok: true });
        throw new Error(`unexpected ${toolId}`);
      }) as RunChatopsTool,
    });
    await h.boot.service.start();
    h.socket.emit(mention("C0", "U_BOB", "@nimbus who is on call?", "35"));
    // Non-JSON → raw string → not an object → emailless → unmapped → refusal under refuse mode.
    await until(() => h.audits.some((a) => a.actionType === "chatops.refusal"));
    expect(h.audits.map((a) => a.actionType)).toContain("chatops.refusal");
    await h.boot.service.stop();
  });

  test("teams onActivity without serviceUrl/conversationId → no serviceUrl recorded (lines 323-324)", async () => {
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
      validateTeamsJwt: () => Promise.resolve(true),
    });
    await h.boot.service.start();
    const surface = h.boot.teamsSurface;
    expect(surface).toBeDefined();
    // An activity lacking serviceUrl (and one lacking conversation.id) must skip the map write but
    // still forward to the adapter — exercising the false side of the typeof guards.
    await surface?.onActivity({
      type: "message",
      id: "a0",
      from: { id: "T_USER" },
      conversation: { id: "19:conv" },
      text: "<at>nimbus</at> hi",
    });
    await surface?.onActivity({
      type: "message",
      id: "a1",
      serviceUrl: "https://smba.example/emea/",
      from: { id: "T_USER" },
      text: "<at>nimbus</at> hi",
    });
    // public-read namespace → a read reply still posts (default serviceUrl resolver returns none).
    await until(() => h.posts.length >= 1);
    await h.boot.service.stop();
  });

  test("user lookup tolerates an MCP content-envelope result (unwrapToolResult)", async () => {
    // Slack `users.info` can arrive wrapped in an MCP `{ content: [{ text: "<json>" }] }` envelope;
    // the boot must unwrap it before reading the profile email. A successful unwrap → mapped user →
    // engine answer posted (no refusal audit row).
    const localPosts: { channel: string; text: string }[] = [];
    const h = await buildHarness({
      runTool: ((_platform, toolId, args) => {
        if (toolId === "slack_socket_open") return Promise.resolve({ url: "wss://fake" });
        if (toolId === "slack_user_info") {
          const user = (args as { user: string }).user;
          const email = SLACK_EMAILS[user];
          return Promise.resolve({
            content: [
              {
                text: JSON.stringify(
                  email === undefined ? { user: {} } : { user: { profile: { email } } },
                ),
              },
            ],
          });
        }
        if (toolId === "slack_chat_post") {
          const a = args as { channel: string; text: string };
          localPosts.push({ channel: a.channel, text: a.text });
          return Promise.resolve({ ok: true });
        }
        throw new Error(`unexpected tool ${toolId}`);
      }) as RunChatopsTool,
    });
    await h.boot.service.start();
    h.socket.emit(mention("C0", "U_BOB", "@nimbus who is on call for payment-service?", "20"));
    await until(() => localPosts.length === 1);
    expect(localPosts[0]?.channel).toBe("C0");
    expect(h.audits.find((a) => a.actionType === "chatops.refusal")).toBeUndefined();
    await h.boot.service.stop();
  });

  test("a failed egress-ledger append on the reply post does not crash the process — logs at `error` instead (fix 4, design §13.1)", async () => {
    const logErrorCalls: { fields: Record<string, unknown>; msg: string }[] = [];
    const h = await buildHarness({
      logError: (fields, msg) => {
        logErrorCalls.push({ fields, msg });
      },
    });
    await h.boot.service.start();
    fixture.db.close(); // make the reply post's ledger append fail (mirrors chatops-egress.test.ts)
    // Before fix 4 this propagated all the way to the process's `unhandledRejection` handler and
    // took the whole gateway down — the crash trace fix 4's doc comment names. If the fix regresses,
    // this `emit` throws synchronously inside `FakeSocket.emit` (the un-awaited `void this.onFrame`
    // rejection surfaces there in bun:test) rather than merely timing out.
    h.socket.emit(mention("C0", "U_BOB", "@nimbus who is on call for payment-service?", "40"));
    await until(() => logErrorCalls.length === 1);
    // Fail-closed: the append happens BEFORE the post, so a failed append means nothing posted.
    expect(h.posts).toHaveLength(0);
    expect(logErrorCalls[0]?.msg).toContain("egress ledger append failed");
    // Unhashed, per §13.1 — the log is not the ledger and carries a different threat model.
    expect(logErrorCalls[0]?.fields["channelId"]).toBe("C0");
    expect(logErrorCalls[0]?.fields["postKind"]).toBe("reply");
    expect(logErrorCalls[0]?.fields["platform"]).toBe("slack");
    expect(logErrorCalls[0]?.fields["err"]).toBeInstanceOf(Error);
    fixture.db = new Database(":memory:"); // so afterEach's close() is valid
    await h.boot.service.stop();
  });

  test("a failed approval-card append leaves no resolvable pending approval (regression: containment must not leave stale pending state)", async () => {
    // Fails exactly the FIRST `.run()` (the approval card's INSERT — nothing is posted before it
    // for a write command) and behaves normally after, so the SAME boot/db survives to prove what
    // happens to a later, unrelated message — unlike `db.close()`, which breaks every future
    // append and cannot show a "recovered" channel's behavior.
    let armed = true;
    const flakyDb = {
      query: (sql: string) => fixture.db.query(sql),
      run: (sql: string, params?: unknown[]) => {
        if (armed) {
          armed = false;
          throw new Error("simulated egress-ledger append failure");
        }
        return params === undefined ? fixture.db.run(sql) : fixture.db.run(sql, params as never);
      },
      exec: (sql: string) => fixture.db.exec(sql),
      close: () => fixture.db.close(),
    } as unknown as Database;

    const logErrorCalls: { fields: Record<string, unknown>; msg: string }[] = [];
    const h = await buildHarness({
      db: flakyDb,
      logError: (fields, msg) => {
        logErrorCalls.push({ fields, msg });
      },
    });
    await h.boot.service.start();
    h.socket.emit(
      mention(
        "C0",
        "U_BOB",
        "@nimbus run deployment.rollback service=payment-service version=v1.4",
        "50",
      ),
    );
    await until(() => logErrorCalls.length === 1);
    // Fail-closed: append-before-post means the owner was never shown a card.
    expect(logErrorCalls[0]?.fields["postKind"]).toBe("approvalCard");
    expect(h.posts.some((p) => p.text.includes("Approval needed"))).toBe(false);

    // The regression this guards against: before the fix, `pendingCardByChannel` still held the
    // entry set just before the failed post, so a mapped owner's "approve" for a card that was
    // never shown still found it "live" and silently resolved/consumed it there. That specific
    // write was always doomed regardless of this fix (the same `EgressAppendFailedError` also
    // propagates, uncaught, through `resolveDelegatedApproval`'s `requestRemote()` call and fails
    // THAT request closed before this second message is even sent) — so the connector
    // dispatcher's call count alone is zero in both the fixed and unfixed states and cannot, by
    // itself, distinguish them. The distinguishing, revert-sensitive signal is what happens to
    // the *second* message: unfixed, the stale entry makes it match the live-card branch and
    // return silently with no reply; fixed, it falls through to ordinary command routing (a plain
    // "read" query, since "approve" alone is not a `run …` command) and gets a normal reply.
    // Assert both: the safety invariant, and the discriminator that actually red-proves the fix.
    h.socket.emit(mention("C0", "U_ALICE", "@nimbus approve", "51"));
    await until(() => h.posts.some((p) => p.channel === "C0" && p.text.includes("approve")));
    expect(h.dispatched).toHaveLength(0); // the connector dispatcher's call count — the invariant

    await h.boot.service.stop();
  });
});
