import { afterEach } from "bun:test";
import type { BoxKeypair } from "../lan-crypto.ts";
import { generateBoxKeypair } from "../lan-crypto.ts";
import { LanServer, type LanServerOptions } from "../lan-server.ts";
import type { LanPeerMatch } from "../lan-wire.ts";
import { fakePairing } from "./pairing-fakes.ts";

export interface Harness {
  server: LanServer;
  port: number;
  host: BoxKeypair;
  client: BoxKeypair;
  failures: string[];
  messages: Array<{ method: string; params: unknown; peer: LanPeerMatch }>;
  negotiated: Uint8Array[];
  lookups: Uint8Array[];
  oldWire: string[];
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupLanServerV2Tests() {
  let current: LanServer | undefined;

  afterEach(async () => {
    await current?.stop();
    current = undefined;
  });

  async function start(
    over: Partial<LanServerOptions> & {
      protoVersion?: 1 | 2;
      /** A mutable protocol record: flipping `box.v` changes what isKnownPeer returns from then on. */
      protoBox?: { v: 1 | 2 };
      allowed?: boolean;
      known?: boolean;
      pairingOpen?: boolean;
      reply?: unknown;
    } = {},
  ): Promise<Harness> {
    const host = generateBoxKeypair();
    const client = generateBoxKeypair();
    const failures: string[] = [];
    const messages: Harness["messages"] = [];
    const negotiated: Uint8Array[] = [];
    const lookups: Uint8Array[] = [];
    const oldWire: string[] = [];
    const { protoVersion, protoBox, allowed, known, pairingOpen, reply, ...opts } = over;
    const server = new LanServer({
      bind: "127.0.0.1",
      port: 0,
      hostKeypair: host,
      onMessage: async (method, params, peer) => {
        messages.push({ method, params, peer });
        return reply ?? { echoed: method };
      },
      isKnownPeer: (pubkey) => {
        lookups.push(pubkey);
        if (known === false) return null;
        return Buffer.compare(Buffer.from(pubkey), Buffer.from(client.publicKey)) === 0
          ? {
              peerId: "peer:test",
              writeAllowed: false,
              protoVersion: protoBox?.v ?? protoVersion ?? 1,
            }
          : null;
      },
      onPeerNegotiated: (pubkey) => {
        negotiated.push(pubkey);
      },
      registerPeer: () => "peer:paired",
      rateLimit: {
        checkAllowed: () => allowed !== false,
        recordFailure: (ip) => failures.push(ip),
        recordSuccess: () => {},
      },
      pairing: { ...fakePairing(), isOpen: () => pairingOpen === true },
      onOldWireRefused: (ip) => oldWire.push(ip),
      ...opts,
    });
    await server.start();
    current = server;
    const addr = server.listenAddr();
    if (!addr) throw new Error("no listen address");
    return {
      server,
      port: addr.port,
      host,
      client,
      failures,
      messages,
      negotiated,
      lookups,
      oldWire,
    };
  }

  return { start };
}
