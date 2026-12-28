import { describe, expect, it } from "bun:test";
import { KnownNamespaceStore } from "../index/known-namespace-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import type { SendFederatedOverWireOptions } from "../ipc/lan-client.ts";
import type { BoxKeypair } from "../ipc/lan-crypto.ts";
import { emitGhostBrief, runGhost } from "./ghost.ts";
import { syncSymbol } from "./testing/teammate.test-helpers.ts";

/**
 * Polls `predicate()` until it returns true or the deadline passes.
 * Deterministic replacement for fixed `setTimeout` sleeps in emit tests.
 */
async function waitForNotify(
  predicate: () => boolean,
  { timeoutMs = 1_000, stepMs = 5 }: { timeoutMs?: number; stepMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`waitForNotify: timed out after ${timeoutMs} ms`);
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

const SELF: BoxKeypair = { publicKey: new Uint8Array(32), secretKey: new Uint8Array(32) };

describe("runGhost", () => {
  it("ranks contacts by expertise and pulls matching context", async () => {
    const db = openMigratedMemoryDb();
    syncSymbol(db, "src/auth.ts", "signIn");
    const index = new LocalIndex(db);
    index.addLanPeer({
      peerId: "peer:aa",
      peerPubkey: new Uint8Array(32).fill(1),
      direction: "outbound",
      hostIp: "127.0.0.1",
      hostPort: 7401,
      displayName: "Alice",
    });
    const send = async ({ method }: SendFederatedOverWireOptions) => {
      if (method === "federation.expertise") return { rank: "high" };
      return {
        kind: "ok",
        response: {
          items: [
            {
              id: "i1",
              service: "github",
              type: "pr",
              title: "fix race in src/auth.ts",
              snippet: "y",
              modifiedAt: 20,
            },
            {
              id: "i2",
              service: "github",
              type: "pr",
              title: "unrelated change",
              snippet: "z",
              modifiedAt: 10,
            },
          ],
        },
      };
    };
    const brief = await runGhost(
      { file: "src/auth.ts", namespaces: ["project:zurich"] },
      {
        db,
        index,
        selfIdentity: SELF,
        sendOverWire: send,
        store: new KnownNamespaceStore(db),
        sessionId: "s1",
        notify: () => {},
      },
    );
    expect(brief.kind).toBe("ghost");
    expect(brief.findings).toHaveLength(1);
    expect(brief.findings[0]?.expert).toBe("Alice");
    expect(brief.findings[0]?.rank).toBe("high");
    expect(brief.findings[0]?.context.map((c) => c.title)).toEqual(["fix race in src/auth.ts"]);
    db.close();
  });

  it("emits a gap when there are no paired peers", async () => {
    const db = openMigratedMemoryDb();
    const index = new LocalIndex(db);
    const brief = await runGhost(
      { file: "auth.ts", namespaces: ["ns"] },
      {
        db,
        index,
        selfIdentity: SELF,
        sendOverWire: async () => ({ kind: "ok", response: { items: [] } }),
        store: new KnownNamespaceStore(db),
        sessionId: "s1",
        notify: () => {},
      },
    );
    expect(brief.findings).toHaveLength(0);
    expect(brief.gaps.length).toBeGreaterThan(0);
    db.close();
  });

  it("leaves out a commit when no code indexed here has the file", async () => {
    const db = openMigratedMemoryDb();
    const index = new LocalIndex(db);
    index.addLanPeer({
      peerId: "peer:aa",
      peerPubkey: new Uint8Array(32).fill(1),
      direction: "outbound",
      hostIp: "127.0.0.1",
      hostPort: 7401,
      displayName: "Alice",
    });
    const send = async ({ method }: SendFederatedOverWireOptions) => {
      if (method === "federation.expertise") return { rank: "medium" };
      return {
        kind: "ok",
        response: {
          items: [
            {
              id: "c1",
              service: "github",
              type: "git_commit",
              title: "old commit gone.ts",
              snippet: "",
              modifiedAt: 5,
            },
            {
              id: "p1",
              service: "github",
              type: "pr",
              title: "PR about gone.ts",
              snippet: "",
              modifiedAt: 9,
            },
          ],
        },
      };
    };
    const brief = await runGhost(
      { file: "gone.ts", namespaces: ["ns"] },
      {
        db,
        index,
        selfIdentity: SELF,
        sendOverWire: send,
        store: new KnownNamespaceStore(db),
        sessionId: "s1",
        notify: () => {},
      },
    );
    // The commit is dropped and the PR kept: one finding, whose context has only the PR.
    expect(brief.findings).toHaveLength(1);
    expect(brief.findings[0]?.rank).toBe("medium");
    expect(brief.findings[0]?.context.map((c) => c.title)).toEqual(["PR about gone.ts"]);
    db.close();
  });

  it("counts a teammate as low when their gateway gives no rank, since their items name the file", async () => {
    const db = openMigratedMemoryDb();
    syncSymbol(db, "src/auth.ts", "signIn");
    const index = new LocalIndex(db);
    index.addLanPeer({
      peerId: "peer:bb",
      peerPubkey: new Uint8Array(32).fill(2),
      direction: "outbound",
      hostIp: "127.0.0.1",
      hostPort: 7402,
      displayName: "Bob",
    });
    const send = async ({ method }: SendFederatedOverWireOptions) => {
      if (method === "federation.expertise") return { rank: "none" };
      return {
        kind: "ok",
        response: {
          items: [
            {
              id: "i1",
              service: "github",
              type: "pr",
              title: "src/auth.ts",
              snippet: "",
              modifiedAt: 1,
            },
          ],
        },
      };
    };
    const brief = await runGhost(
      { file: "src/auth.ts", namespaces: ["ns"] },
      {
        db,
        index,
        selfIdentity: SELF,
        sendOverWire: send,
        store: new KnownNamespaceStore(db),
        sessionId: "s1",
        notify: () => {},
      },
    );
    expect(brief.findings.map((f) => [f.expert, f.rank])).toEqual([["Bob", "low"]]);
    db.close();
  });

  it("sorts findings by expertise weight (high before low) and drops non-matching items", async () => {
    const db = openMigratedMemoryDb();
    syncSymbol(db, "src/auth.ts", "signIn");
    const index = new LocalIndex(db);
    index.addLanPeer({
      peerId: "peer:aa",
      peerPubkey: new Uint8Array(32).fill(1),
      direction: "outbound",
      hostIp: "127.0.0.1",
      hostPort: 7401,
      displayName: "Alice",
    });
    index.addLanPeer({
      peerId: "peer:bb",
      peerPubkey: new Uint8Array(32).fill(2),
      direction: "outbound",
      hostIp: "127.0.0.1",
      hostPort: 7402,
      displayName: "Bob",
    });
    const send = async ({ peerPubkey: pubkey, method }: SendFederatedOverWireOptions) => {
      if (method === "federation.expertise") {
        // Alice = low, Bob = high — findings must come back Bob-then-Alice after the weight sort.
        return { rank: pubkey[0] === 1 ? "low" : "high" };
      }
      if (pubkey[0] === 1) {
        return {
          kind: "ok",
          response: {
            items: [
              {
                id: "a1",
                service: "github",
                type: "pr",
                title: "touch src/auth.ts",
                snippet: "",
                modifiedAt: 1,
              },
              // a non-matching item — exercises the `matched.length === 0` skip branch.
              {
                id: "a2",
                service: "github",
                type: "pr",
                title: "unrelated docs",
                snippet: "nope",
                modifiedAt: 2,
              },
            ],
          },
        };
      }
      return {
        kind: "ok",
        response: {
          items: [
            {
              id: "b1",
              service: "github",
              type: "issue",
              title: "bug in src/auth.ts",
              snippet: "",
              modifiedAt: 3,
            },
          ],
        },
      };
    };
    const brief = await runGhost(
      { file: "src/auth.ts", namespaces: ["ns"] },
      {
        db,
        index,
        selfIdentity: SELF,
        sendOverWire: send,
        store: new KnownNamespaceStore(db),
        sessionId: "s1",
        notify: () => {},
      },
    );
    expect(brief.findings.map((f) => f.expert)).toEqual(["Bob", "Alice"]);
    expect(brief.findings[1]?.context.map((c) => c.title)).toEqual(["touch src/auth.ts"]);
    db.close();
  });

  it("drops a ranked peer that returned no matching context, and uses peerId when the displayName is null", async () => {
    const db = openMigratedMemoryDb();
    syncSymbol(db, "src/auth.ts", "signIn");
    const index = new LocalIndex(db);
    // peer:aa is ranked but every item misses the token => skipped (br: matched.length === 0 +
    // context.length === 0). peer:bb has a null displayName but a matching item => suggestedContact
    // falls back to the peerId.
    index.addLanPeer({
      peerId: "peer:aa",
      peerPubkey: new Uint8Array(32).fill(1),
      direction: "outbound",
      hostIp: "127.0.0.1",
      hostPort: 7401,
      displayName: "Alice",
    });
    index.addLanPeer({
      peerId: "peer:bb",
      peerPubkey: new Uint8Array(32).fill(2),
      direction: "outbound",
      hostIp: "127.0.0.1",
      hostPort: 7402,
      // no displayName -> null in the row
    });
    const send = async ({ peerPubkey: pubkey, method }: SendFederatedOverWireOptions) => {
      if (method === "federation.expertise") return { rank: "medium" };
      if (pubkey[0] === 1) {
        return {
          kind: "ok",
          response: {
            items: [
              {
                id: "a1",
                service: "github",
                type: "pr",
                title: "totally unrelated",
                snippet: "nope",
                modifiedAt: 1,
              },
            ],
          },
        };
      }
      return {
        kind: "ok",
        response: {
          items: [
            {
              id: "b1",
              service: "github",
              type: "issue",
              title: "bug in src/auth.ts",
              snippet: "",
              modifiedAt: 2,
            },
          ],
        },
      };
    };
    const brief = await runGhost(
      { file: "src/auth.ts", namespaces: ["ns"] },
      {
        db,
        index,
        selfIdentity: SELF,
        sendOverWire: send,
        store: new KnownNamespaceStore(db),
        sessionId: "s1",
        notify: () => {},
      },
    );
    expect(brief.findings).toHaveLength(1);
    expect(brief.findings[0]?.peerId).toBe("peer:bb");
    expect(brief.findings[0]?.expert).toBeNull();
    expect(brief.findings[0]?.suggestedContact).toBe("Ask peer:bb (medium relevance)");
    db.close();
  });

  it("emitGhostBrief threads an injected synthesis runner into the brief pipeline", async () => {
    const db = openMigratedMemoryDb();
    const index = new LocalIndex(db);
    const events: Array<{ method: string; params: unknown }> = [];
    let runnerCalls = 0;
    const res = await emitGhostBrief(
      { file: "x.ts", namespaces: [] },
      {
        db,
        index,
        selfIdentity: SELF,
        sendOverWire: async () => ({ kind: "ok", response: { items: [] } }),
        store: new KnownNamespaceStore(db),
        sessionId: "s-llm",
        notify: (method, params) => events.push({ method, params }),
        runner: {
          run: async () => {
            runnerCalls += 1;
            return {
              ok: true as const,
              markdown: "synthesized",
              model: "test-model",
              remote: false,
            };
          },
        },
      },
    );
    expect(res.sessionId).toBe("s-llm");
    await waitForNotify(() => events.some((e) => e.method === "ghost.briefReady"));
    expect(events.some((e) => e.method === "ghost.briefReady")).toBe(true);
    // An empty ghost brief has no prose, so synthesize() does not prompt the injected runner and
    // the brief goes out deterministic with the "nothing to rewrite" provenance.
    expect(runnerCalls).toBe(0);
    const ready = events.find((e) => e.method === "ghost.briefReady");
    expect((ready?.params as { synthesis: unknown } | undefined)?.synthesis).toEqual({
      attempted: false,
      reason: "nothing_to_rewrite",
    });
    db.close();
  });

  it("emitGhostBrief notifies ghost.briefReady with the brief", async () => {
    const db = openMigratedMemoryDb();
    const index = new LocalIndex(db);
    const events: Array<{ method: string; params: unknown }> = [];
    const res = await emitGhostBrief(
      { file: "x.ts", namespaces: [] },
      {
        db,
        index,
        selfIdentity: SELF,
        sendOverWire: async () => ({ kind: "ok", response: { items: [] } }),
        store: new KnownNamespaceStore(db),
        sessionId: "s9",
        notify: (method, params) => events.push({ method, params }),
      },
    );
    expect(res.sessionId).toBe("s9");
    // emitBriefWithSynthesis runs the build fire-and-forget; poll until the notification arrives.
    await waitForNotify(() => events.some((e) => e.method === "ghost.briefReady"));
    expect(events.some((e) => e.method === "ghost.briefReady")).toBe(true);
    db.close();
  });
});
