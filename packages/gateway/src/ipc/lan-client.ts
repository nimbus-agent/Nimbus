import type { Socket } from "bun";
import { assertNotPanicLatched, PANIC_LATCHED, type PanicLatch } from "../panic/panic-latch.ts";
import type { BoxKeypair } from "./lan-crypto.ts";
import { outboundPairHandshake as pairHandshake } from "./lan-pair-client.ts";
import { createInitiatorHandshake, MAX_RECORD_FRAME } from "./lan-session.ts";
import { DEFAULT_TIMEOUT_MS, flushWriter, makeFrameReader, writeFrame } from "./lan-wire.ts";

export { buildFrame, MAX_HANDSHAKE_FRAME } from "./lan-wire.ts";
export { makeFrameReader, writeFrame };

/**
 * The gateway's panic latch, as seen by the outbound client (`nimbus panic`, step 1). This module is
 * the one place an outbound LAN session is opened (`createInitiatorHandshake`, and the pair
 * initiator through {@link outboundPairHandshake}; `panic/panic-latch.test.ts` holds both single),
 * and every holder of the identity keypair (peer fan-out, delegated requests, federation RPCs, the
 * agents fan-out, share delivery, pairing) reaches the wire only through it. So binding the latch
 * here makes each of them refuse once panic has run, whatever keypair it captured at boot, and ends
 * the calls that are open when it runs: a colleague may be deciding for minutes.
 *
 * Module-level because the senders are plain functions handed around as DI defaults. Production
 * assembly binds the one gateway latch (`platform/assemble/panic-latch-boot.ts`); unbound means
 * never tripped.
 */
let outboundPanicLatch: PanicLatch | undefined;

/** Bind the outbound panic latch; returns an unbind (it clears only if `latch` is still bound). */
export function bindOutboundPanicLatch(latch: PanicLatch): () => void {
  outboundPanicLatch = latch;
  return () => {
    if (outboundPanicLatch === latch) outboundPanicLatch = undefined;
  };
}

/**
 * The production outbound pair handshake (PeerPairing DI default): Noise XXpsk0, FS2. Refused with
 * `panic_latched` once the bound panic latch is tripped, before any socket opens.
 */
export async function outboundPairHandshake(
  ...args: Parameters<typeof pairHandshake>
): Promise<Uint8Array> {
  assertNotPanicLatched(outboundPanicLatch);
  return pairHandshake(...args);
}

/**
 * The link policy for one peer (LAN forward secrecy, invariant I56). Built by
 * `federation/lan-link.ts` from the peer row; REQUIRED on every call so a caller cannot forget the
 * ratchet write.
 */
export interface LanLink {
  /** What this peer has completed with us (`lan_peers.proto_version`): 1 until its first v2 session. */
  known: 1 | 2;
  /** Called once, when a v2 handshake completes with a peer that was still recorded at 1. */
  onNegotiated?: ((version: 2) => void) | undefined;
  /** Called when any handshake completes with this peer. Must not throw. */
  onSession?: (() => void) | undefined;
}

/** The text a stale pin or a re-installed peer produces (spec section 9: message 1 fails silently). */
export const NO_REPLY_HINT =
  "lan-client: no reply: the peer may have been re-paired or reset (run `nimbus team pair` again), or it runs a version from before LAN forward secrecy, whose old wire this version no longer speaks (upgrade that peer to the same release or newer)";

/** The two limits of an exchange: the second clock starts when the first one's work is done. */
interface ExchangeLimits {
  readonly handshakeMs: number;
  readonly answerMs: number;
}

/**
 * One v2 exchange: Noise IK handshake, then the request as records, then records until the reply
 * message is whole. Resolves with the reply message bytes. Only a failure BEFORE message 2 arrives
 * gets the no-reply hint (an old server, a stale pin, or a reset or lost peer).
 */
function exchangeV2(
  host: string,
  port: number,
  selfKp: BoxKeypair,
  peerPubkey: Uint8Array,
  request: Uint8Array,
  limits: ExchangeLimits,
  onHandshake: () => void,
): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const handshake = createInitiatorHandshake({ s: selfKp, rs: peerPubkey });
    const reader = makeFrameReader(MAX_RECORD_FRAME);
    let session: ReturnType<typeof handshake.finish> | undefined;
    let settled = false;
    let conn: Socket<undefined> | undefined;
    let offPanic: (() => void) | undefined;
    const finish = (body: Uint8Array | undefined, err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      offPanic?.();
      // Every terminal outcome closes the socket, so a peer that never answers cannot hold it open.
      conn?.end();
      if (err) reject(err);
      else resolve(body as Uint8Array);
    };
    const failAfter = (ms: number, message: string): ReturnType<typeof setTimeout> =>
      setTimeout(() => finish(undefined, new Error(message)), ms);
    let timer = failAfter(
      limits.handshakeMs,
      "lan-client: handshake timeout (no reply from the peer; if it runs a version from before LAN forward secrecy, upgrade it)",
    );
    offPanic = outboundPanicLatch?.onTrip(() => finish(undefined, new Error(PANIC_LATCHED)));
    const step = (socket: Socket<undefined>, frame: Uint8Array): boolean => {
      if (session === undefined) {
        session = handshake.finish(frame);
        onHandshake();
        // A panic that landed while the handshake was in flight: send no request (the catch in
        // `data` settles the call with `panic_latched` and closes the socket).
        assertNotPanicLatched(outboundPanicLatch);
        // The peer has proved who it is. From here on a person may be deciding.
        clearTimeout(timer);
        timer = failAfter(limits.answerMs, "lan-client: rpc timeout");
        for (const record of session.sealMessage(request)) writeFrame(socket, record);
        return false;
      }
      const message = session.openRecord(frame);
      if (message === undefined) return false;
      // Resolve before socket.end(): Bun fires close() synchronously inside end().
      finish(message);
      socket.end();
      return true;
    };
    Bun.connect<undefined>({
      hostname: host,
      port,
      socket: {
        open(socket) {
          conn = socket;
          // A connection that opens after the call already settled (a timeout) is closed unused.
          if (settled) {
            socket.end();
            return;
          }
          writeFrame(socket, handshake.firstFrameBody);
        },
        data(socket, chunk) {
          if (settled) return;
          reader.push(chunk);
          try {
            for (let frame = reader.next(); frame !== undefined; frame = reader.next()) {
              if (step(socket, frame)) return;
            }
          } catch (e) {
            finish(undefined, e as Error);
            socket.end();
          }
        },
        drain(socket) {
          flushWriter(socket);
        },
        close() {
          finish(
            undefined,
            session === undefined
              ? new Error(NO_REPLY_HINT)
              : new Error("lan-client: connection closed mid-exchange"),
          );
        },
        error(_s, e) {
          finish(undefined, e);
        },
      },
    }).catch((e: unknown) => finish(undefined, e as Error));
  });
}

/** The arguments of {@link sendFederatedOverWire}. */
export type SendFederatedOverWireOptions = {
  readonly host: string;
  readonly port: number;
  readonly selfKp: BoxKeypair;
  readonly peerPubkey: Uint8Array;
  readonly method: string;
  readonly params: unknown;
  /**
   * How long to wait for the answer once the handshake is done. Required: only the caller knows
   * whether a program or a person gives it (`federation/question-window.ts` names the limits).
   */
  readonly answerTimeoutMs: number;
  /** How long the peer has to prove who it is; the wire's own limit unless given. */
  readonly handshakeTimeoutMs?: number | undefined;
  readonly link: LanLink;
};

/**
 * Send one authenticated federation RPC to a paired peer and return its result. Every call is a
 * v2 (Noise IK) session; no other wire exists (FS3), so a peer on a version from before LAN forward
 * secrecy gets no answer to message 1 and the call fails with `NO_REPLY_HINT` or the handshake-timeout
 * text, both of which tell the owner to upgrade it.
 */
export async function sendFederatedOverWire(opts: SendFederatedOverWireOptions): Promise<unknown> {
  assertNotPanicLatched(outboundPanicLatch);
  const { host, port, selfKp, peerPubkey, method, params, link } = opts;
  const limits: ExchangeLimits = {
    handshakeMs: opts.handshakeTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    answerMs: opts.answerTimeoutMs,
  };
  const request = new TextEncoder().encode(JSON.stringify({ id: 1, method, params }));
  const reply = await exchangeV2(host, port, selfKp, peerPubkey, request, limits, () => {
    if (link.known === 1) link.onNegotiated?.(2);
    link.onSession?.();
  });
  const resp = JSON.parse(new TextDecoder().decode(reply)) as {
    result?: unknown;
    error?: { code?: string; message?: string };
  };
  if (resp.error !== undefined) {
    throw new Error(
      `lan-client: peer error ${resp.error.code ?? ""} ${resp.error.message ?? ""}`.trim(),
    );
  }
  return resp.result;
}
