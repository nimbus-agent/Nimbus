import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConnectorDispatcher } from "../../engine/types.ts";
import { InMemoryDiscoveryProvider } from "../../federation/discovery.ts";
import { NamespaceStore } from "../../federation/namespace-store.ts";
import { PeerPairing } from "../../federation/peer-pairing.ts";
import { preflightConsent } from "../../federation/preflight-consent-broker.ts";
import type { ForwardShareDeps } from "../../share/share-forward.ts";
import { makeFrameReader } from "../lan-client.ts";
import { generateBoxKeypair } from "../lan-crypto.ts";
import { presentedStaticKey } from "../testing/lan-v2.test-helpers.ts";
import type { TribalRpcCtx } from "../tribal-rpc.ts";
import type { ClientKind } from "./client-kind.ts";
import type { ServerCtx } from "./context.ts";
import {
  tryDispatchFederationRpc,
  tryDispatchPhase4Rpc,
  tryDispatchTribalRpc,
} from "./dispatchers.ts";
import type { CreateIpcServerOptions } from "./options.ts";
import {
  auditRows,
  type Broadcast,
  harness,
  rpcErrorOf,
  setupDispatchersWiringTests,
} from "./testing/dispatchers-wiring.test-helpers.ts";

const { peerListeners, freshIndex, tempDir } = setupDispatchersWiringTests();

// ---------------------------------------------------------------------------
// Federation: who is calling, and the share-forward deps
// ---------------------------------------------------------------------------

describe("federation — what the local socket hands to dispatchFederationRpc", () => {
  const PEER = "peer:remote-1";
  const NAMESPACE = "team-a";

  function fedCtx(extra: Partial<CreateIpcServerOptions> = {}): { ctx: ServerCtx; db: Database } {
    const index = freshIndex();
    const { ctx } = harness({
      localIndex: index,
      federationDiscovery: new InMemoryDiscoveryProvider(),
      federationPairing: new PeerPairing(index),
      ...extra,
    });
    return { ctx, db: index.getDatabase() };
  }

  test("who calls is read from the connection, by its id, and never from a parameter", async () => {
    const { ctx, db } = fedCtx();
    const kinds: Record<string, ClientKind> = { terminal: "cli", agent: "mcp" };
    ctx.getClientKind = (clientId) => kinds[clientId] ?? "unknown";
    const publish = (clientId: string) =>
      tryDispatchFederationRpc(
        ctx,
        "federation.namespace.publish",
        { name: NAMESPACE, filters: [], kind: "cli", clientId: "terminal" },
        clientId,
      );

    for (const clientId of ["agent", "nobody"]) {
      const err = await rpcErrorOf(publish(clientId));
      expect(err.rpcCode).toBe(-32000);
      expect(err.message).toStartWith("ERR_FEDERATION_FORBIDDEN_CLIENT: ");
    }
    const store = new NamespaceStore(db);
    expect(store.getByName(NAMESPACE)).toBeUndefined();
    await publish("terminal");
    expect(store.getByName(NAMESPACE)).toMatchObject({ name: NAMESPACE, ownerSelf: true });
  });

  // Granted and configured, so that the old local path would have asked the owner and run it.
  test("a colleague's question asked by a program on this computer is refused, unasked and unrecorded", async () => {
    const configDir = tempDir("disp-wiring-fed-");
    writeFileSync(
      join(configDir, "nimbus.toml"),
      `[federation.preflight."${NAMESPACE}"]\ncommand = "bun"\nargs = ["--version"]\n`,
      "utf8",
    );
    const { ctx, db } = fedCtx({ configDir });
    ctx.getClientKind = () => "cli";
    const store = new NamespaceStore(db);
    store.publish(NAMESPACE, [{ kind: "service", value: "github" }]);
    store.grant(NAMESPACE, PEER, "viewer", true);
    const waiting = preflightConsent.pendingIds();
    const question = { peerId: PEER, namespace: NAMESPACE, ref: "main", purpose: "pre-merge" };

    for (const method of ["federation.preflight", "federation.query"]) {
      const err = await rpcErrorOf(tryDispatchFederationRpc(ctx, method, question, "terminal"));
      expect(err.rpcCode).toBe(-32000);
      expect(err.message).toBe(
        `ERR_FEDERATION_PEER_ONLY: ${method} answers only a paired gateway, over the network`,
      );
    }
    expect(preflightConsent.pendingIds()).toEqual(waiting);
    expect(auditRows(db, "federation.%")).toEqual([]);
  });

  const forward = (ctx: ServerCtx) =>
    tryDispatchFederationRpc(
      ctx,
      "federation.shareForward",
      { contentHash: "abc123", recipient: "peer:bob" },
      "any-program",
    );

  test("federation.shareForward receives BOTH asker-side deps and consults the resolver", async () => {
    const resolved: string[] = [];
    const { ctx } = fedCtx({
      federationForwardShareDeps: {} as ForwardShareDeps,
      federationResolvePeerPubkey: (peerOrKey) => {
        resolved.push(peerOrKey);
        return undefined;
      },
    });
    const err = await rpcErrorOf(forward(ctx));
    expect(err.rpcCode).toBe(-32602);
    expect(err.message).toBe("ERR_UNKNOWN_RECIPIENT: peer:bob is not a paired gateway");
    expect(resolved).toEqual(["peer:bob"]);
  });

  test("federation.shareForward without the deps fails closed (negative control)", async () => {
    const { ctx } = fedCtx();
    const err = await rpcErrorOf(forward(ctx));
    expect(err.rpcCode).toBe(-32603);
    expect(err.message).toBe("ERR_SHARE_FORWARD_UNAVAILABLE: federation forwarding not configured");
  });
});

// ---------------------------------------------------------------------------
// agents: the federation identity rides into the agents context
// ---------------------------------------------------------------------------

describe("agents.* — the federation identity is the one a peer fan-out presents", () => {
  // `selfIdentity` is consumed only on the wire to a paired peer: its public key is the static key
  // the Noise IK first message carries (encrypted to the responder), its secret key authenticates it.
  // Nothing else in a brief depends on it, so a brief alone cannot show the identity arrived —
  // `agents-rpc.ts` silently falls back to an all-zero keypair. A stand-in peer on loopback
  // holding the static key the asker pins decrypts the key it is greeted with, then hangs up, so the wire call ends at once as a
  // per-peer gap rather than waiting out the client's timeout.
  const PEER = generateBoxKeypair();
  const PEER_PUBKEY = PEER.publicKey;
  const ZERO_KEY_B64 = Buffer.from(new Uint8Array(32)).toString("base64");

  /** A loopback v2 responder that records the static key each greeting presented and closes the connection. */
  function fakePeer(): { readonly port: number; readonly helloKeys: string[] } {
    const helloKeys: string[] = [];
    // One frame reader PER connection, so two greetings could never splice into one frame.
    const listener = Bun.listen<{ reader: ReturnType<typeof makeFrameReader> }>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(socket) {
          socket.data = { reader: makeFrameReader(64 * 1024) };
        },
        data(socket, chunk) {
          socket.data.reader.push(chunk);
          const frame = socket.data.reader.next();
          if (frame === undefined) return;
          const presented = presentedStaticKey(frame, PEER);
          // The v1 retry a peer at protocol 1 gets after this peer hangs up is not a v2 frame: not a greeting.
          if (presented !== undefined) helloKeys.push(Buffer.from(presented).toString("base64"));
          socket.end();
        },
      },
    });
    peerListeners.push(listener);
    return { port: listener.port, helloKeys };
  }

  async function huddleOverOnePeer(
    identity: CreateIpcServerOptions["federationIdentity"],
  ): Promise<{
    readonly sessionId: string;
    readonly broadcasts: Broadcast[];
    readonly helloKeys: string[];
  }> {
    const peer = fakePeer();
    const index = freshIndex();
    index.addLanPeer({
      peerId: "peer:stand-in",
      peerPubkey: PEER_PUBKEY,
      direction: "outbound",
      hostIp: "127.0.0.1",
      hostPort: peer.port,
    });
    const { ctx, broadcasts } = harness({
      localIndex: index,
      ...(identity === undefined ? {} : { federationIdentity: identity }),
    });
    // The brief is built fire-and-forget after the call returns, so wait on the broadcast itself.
    // It comes promptly: the stand-in hangs up after the greeting, and lan-client bounds the call.
    const settled = new Promise<void>((resolve) => {
      const record = ctx.broadcastNotification.bind(ctx);
      ctx.broadcastNotification = (method, params) => {
        record(method, params);
        if (method.startsWith("huddle.brief")) resolve();
      };
    });
    const out = (await tryDispatchPhase4Rpc(
      ctx,
      "agents.huddle",
      { namespaces: ["team-a"] },
      "c1",
    )) as { sessionId: string };
    await settled;
    return { sessionId: out.sessionId, broadcasts, helloKeys: peer.helloKeys };
  }

  test("a federated agent answers through the chain, greeting the peer with the WIRED identity", async () => {
    const identity = { publicKey: new Uint8Array(32).fill(7), secretKey: new Uint8Array(32) };
    const { sessionId, broadcasts, helloKeys } = await huddleOverOnePeer(identity);

    expect(typeof sessionId).toBe("string");
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]?.method).toBe("huddle.briefReady");
    expect(broadcasts[0]?.params["sessionId"]).toBe(sessionId);
    expect(typeof broadcasts[0]?.params["brief"]).toBe("string");
    expect(helloKeys).toEqual([Buffer.from(identity.publicKey).toString("base64")]);
  });

  test("negative control: with no identity wired the same fan-out greets with the zero key", async () => {
    const { broadcasts, helloKeys } = await huddleOverOnePeer(undefined);
    expect(broadcasts.map((b) => b.method)).toEqual(["huddle.briefReady"]);
    expect(helloKeys).toEqual([ZERO_KEY_B64]);
  });
});

// ---------------------------------------------------------------------------
// Tribal (I25): an approved capture returns the page the connector created
// ---------------------------------------------------------------------------

describe("tribal.capture — the submitAction closure the dispatcher builds", () => {
  function tribalCtx(capture: TribalRpcCtx["capture"]): TribalRpcCtx {
    return {
      status: () => ({ enabled: true, clusters: 0 }),
      start: async () => {},
      stop: async () => {},
      list: () => [],
      dismiss: async () => {},
      scan: async () => ({ scanned: 0, fired: 0 }),
      capture,
    };
  }

  test("an owner-approved KB write dispatches once, is ledgered, and yields the page ref", async () => {
    const index = freshIndex();
    const dispatched: unknown[] = [];
    const dispatcher: ConnectorDispatcher = {
      dispatch: async (action) => {
        dispatched.push(action);
        // The MCP tool envelope: a non-text block first (skipped), then the JSON page.
        return {
          content: [
            { type: "image", data: "…" },
            { type: "text", text: JSON.stringify({ id: "page-42", url: "https://notion.so/x" }) },
          ],
        };
      },
    };
    let submitted: unknown;
    const rpc = tribalCtx(async (clusterId, target, submit) => {
      expect(clusterId).toBe("cluster-9");
      expect(target).toBe("notion");
      submitted = await submit({ type: "notion.knowledge.write", payload: { title: "Runbook" } });
      return { ok: true, pageRef: "from-capture" };
    });
    const { ctx } = harness(
      { localIndex: index, tribalRpcCtx: rpc, tribalConnectorDispatcher: dispatcher },
      "approve",
    );

    const out = await tryDispatchTribalRpc(
      ctx,
      "tribal.capture",
      { clusterId: "cluster-9", target: "notion" },
      "c1",
    );

    expect(out).toEqual({ ok: true, pageRef: "from-capture" });
    expect(submitted).toEqual({ status: "approved", result: { pageRef: "notion:page-42" } });
    expect(dispatched).toEqual([{ type: "notion.knowledge.write", payload: { title: "Runbook" } }]);
    // I29: the executor carries the egress sink — one authorized row, appended before dispatch.
    const ledger = index
      .getDatabase()
      .query<{ destination: string; result_status: string }, []>(
        "SELECT destination, result_status FROM egress_ledger",
      )
      .all();
    expect(ledger).toEqual([{ destination: "notion", result_status: "authorized" }]);
  });

  test("a non-object params payload has no clusterId and is refused -32602", async () => {
    let captures = 0;
    const rpc = tribalCtx(async () => {
      captures++;
      return { ok: false, error: "capture_unavailable" };
    });
    const { ctx } = harness({ tribalRpcCtx: rpc });
    const err = await rpcErrorOf(tryDispatchTribalRpc(ctx, "tribal.capture", "cluster-9", "c1"));
    expect(err.rpcCode).toBe(-32602);
    expect(err.message).toBe("ERR_INVALID_PARAMS: clusterId (string) required");
    expect(captures).toBe(0);
  });
});
