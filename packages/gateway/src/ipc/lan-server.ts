import type { Socket, TCPSocketListener } from "bun";
import { withoutAssigneeIds } from "../guard/assignee-ids.ts";
import { redactHoneytokensIn } from "../honeytoken/match.ts";
import { caughtHoneytoken } from "../honeytoken/report.ts";
import { isLoopbackHost } from "../llm/base-url-locality.ts";
import { registerListener } from "../locality/listener-registry.ts";
import { assertNotPanicLatched, type PanicLatch } from "../panic/panic-latch.ts";
import type { BoxKeypair } from "./lan-crypto.ts";
import { type PairHost, pairHandleFirstFrame, pairHandleMessage3 } from "./lan-pair-server.ts";
import { isPairFirstFrame } from "./lan-pair-session.ts";
import { checkLanMethodAllowed, LanError } from "./lan-rpc.ts";
import {
  MAX_LOGICAL_MESSAGE,
  MAX_RECORD_FRAME,
  openResponderHandshake,
  type Session,
  V2_FIRST_BYTE,
} from "./lan-session.ts";
import {
  type LanPeerMatch,
  MAX_HANDSHAKE_FRAME,
  MAX_PENDING_BYTES,
  type PairingService,
  type RateLimiterService,
  writeFramedBytes,
} from "./lan-wire.ts";
import {
  createQueuedSocketWriter,
  type QueuedSocketWriter,
} from "./server/queued-socket-writer.ts";

export { MAX_ENCRYPTED_FRAME } from "./lan-wire.ts";
export type { LanPeerMatch, PairingService, RateLimiterService };
export { MAX_HANDSHAKE_FRAME, MAX_PENDING_BYTES };

export interface LanServerOptions {
  bind: string;
  port: number;
  hostKeypair: BoxKeypair;
  /**
   * Answers one request. `gone` fires when the peer's connection closes, so an answer that waits for a
   * person can end: nobody is asked, and nothing is run, for a peer that hung up.
   */
  onMessage: (
    method: string,
    params: unknown,
    peer: LanPeerMatch,
    gone: AbortSignal,
  ) => Promise<unknown>;
  isKnownPeer: (pubkey: Uint8Array) => LanPeerMatch | null;
  /** `protoVersion` is 2 for an XXpsk0 pairing (D-FS-17), the only way a peer is registered. */
  registerPeer: (pubkey: Uint8Array, peerIp: string, protoVersion?: 1 | 2) => string;
  rateLimit: RateLimiterService;
  pairing: PairingService;
  /**
   * Called (with the peer's address) when a connection opens with the old v1 wire's JSON first frame:
   * the connection is closed with no reply and counted as a failure, and this lets the owner be told
   * to upgrade that peer. Never called for a v2 handshake.
   */
  onOldWireRefused?: (peerIp: string) => void;
  /** D-FS-11: a socket that has not finished its handshake in this long is closed and counted. Default 10,000. */
  handshakeDeadlineMs?: number;
  /**
   * Called when a peer completes a v2 session and its recorded protocol was not yet 2, BEFORE message 2
   * is sent: the downgrade ratchet write (invariant I56). If it throws, the session is refused.
   */
  onPeerNegotiated?: (pubkey: Uint8Array) => void;
  /** Called when any session with a known peer is live, after message 2. Must not throw. */
  onPeerSession?: (pubkey: Uint8Array) => void;
  /**
   * The gateway's panic latch (`nimbus panic`, step 1). Once tripped, `start()` refuses with
   * `panic_latched` for the rest of this process, so nothing in-process can bring the listener back.
   * Absent (tests, other assemblies) means never tripped.
   */
  panicLatch?: PanicLatch | undefined;
  /**
   * Where a failed pairing-store lookup is reported (the socket is closed, nothing is dispatched).
   * The line names the error only: never a key, an address or a peer id. Default: stderr.
   */
  warn?: (message: string) => void;
}

export const DEFAULT_HANDSHAKE_DEADLINE_MS = 10_000;
/** The removed v1 wire opened with a JSON first frame, so its first byte is `{`. */
const OLD_WIRE_FIRST_BYTE = 0x7b;

/** Which wire a connection speaks, fixed by its first byte (D-FS-9): only v2 exists. */
type WireMode = "unknown" | "v2";

interface SessionState extends PairHost {
  mode: WireMode;
  peerMatch?: LanPeerMatch;
  /**
   * The peer's static key from the handshake: every record re-checks it against the pairing store,
   * so a pairing removed while the session is open (`nimbus team revoke-peer`, `lan remove`, panic)
   * ends the session at its next record.
   */
  remoteStatic?: Uint8Array;
  /** The v2 transport once message 2 was sent. */
  v2?: Session;
  /** True while this socket's drain task is running (see `handleChunk`). */
  draining?: boolean;
  /** D-FS-11: closes a socket that never finishes its handshake. */
  handshakeTimer?: ReturnType<typeof setTimeout> | undefined;
  peerIp: string;
  /** Aborted when the socket closes, whoever closed it: the `gone` signal of its requests. */
  gone: AbortController;
  buffer: Uint8Array;
  /** Every write and end goes through this; Bun's raw `write()` drops what the kernel refuses. */
  writer: QueuedSocketWriter;
}

export class LanServer {
  private instance: TCPSocketListener<SessionState> | undefined;
  private unregisterListener: (() => void) | undefined;

  constructor(private readonly opts: LanServerOptions) {}

  // start()/stop() do synchronous work behind a Promise contract their callers await; `Promise.try`
  // keeps a failure (e.g. a bind error from `Bun.listen`) a rejection rather than a synchronous throw.
  start(): Promise<void> {
    return Promise.try(() => {
      assertNotPanicLatched(this.opts.panicLatch);
      this.instance = Bun.listen<SessionState>({
        hostname: this.opts.bind,
        port: this.opts.port,
        socket: {
          open: (socket) => {
            socket.data = {
              mode: "unknown",
              peerIp: socket.remoteAddress,
              gone: new AbortController(),
              buffer: new Uint8Array(0),
              writer: createQueuedSocketWriter(socket),
            };
            this.armHandshakeDeadline(socket);
          },
          drain: (socket) => {
            socket.data.writer.flush();
          },
          data: (socket, chunk) => {
            void this.handleChunk(socket, chunk);
          },
          close: (socket) => this.connectionOver(socket),
          error: (socket) => this.connectionOver(socket),
        },
      });
      this.unregisterListener = registerListener(() => {
        const a = this.listenAddr();
        return a === undefined
          ? null
          : {
              name: "lan",
              address: `${a.host}:${String(a.port)}`,
              loopback: isLoopbackHost(a.host),
            };
      });
    });
  }

  stop(): Promise<void> {
    return Promise.try(() => {
      this.instance?.stop(true);
      this.instance = undefined;
      this.unregisterListener?.();
      this.unregisterListener = undefined;
    });
  }

  listenAddr(): { host: string; port: number } | undefined {
    if (!this.instance) return undefined;
    return { host: this.opts.bind, port: this.instance.port };
  }

  private connectionOver(socket: Socket<SessionState>): void {
    clearTimeout(socket.data.handshakeTimer);
    socket.data.gone.abort();
  }

  private async handleChunk(socket: Socket<SessionState>, chunk: Uint8Array): Promise<void> {
    // A terminal decision ends the socket only once its last reply has drained, so input can still
    // arrive in between. Nothing after that decision may be parsed: a rejected session must not go
    // on to pair, say hello or dispatch.
    if (socket.data.writer.isEnding()) return;
    if (!this.appendChunk(socket, chunk)) return;
    // ONE drain task per socket: a later chunk only appends bytes (above, capped) and the running task
    // picks them up, so request B is never dispatched while request A (a consent wait) is in flight,
    // and replies keep the order of requests.
    if (socket.data.draining === true) return;
    socket.data.draining = true;
    try {
      await this.drainFrames(socket);
    } finally {
      socket.data.draining = false;
    }
  }

  private async drainFrames(socket: Socket<SessionState>): Promise<void> {
    while (socket.data.buffer.length >= 4) {
      // Re-checked every pass: the previous frame (or an await inside it) may have ended the session,
      // and the peer may have hung up while a person was asked: what it still had queued is dropped.
      if (socket.data.writer.isEnding() || socket.data.gone.signal.aborted) return;
      const payload = this.takeFrame(socket);
      if (payload === undefined) return;

      await this.dispatchFrame(socket, payload); // NOSONAR S9382: sequential by design - frames are a stream: the handshake sets the session state the next frame is read with, and a peer's RPCs (which can raise consent prompts) are answered one at a time, in order
    }
  }

  /** D-FS-11: arms the timer that closes a socket which has not finished its handshake. */
  private armHandshakeDeadline(socket: Socket<SessionState>): void {
    const ms = this.opts.handshakeDeadlineMs ?? DEFAULT_HANDSHAKE_DEADLINE_MS;
    socket.data.handshakeTimer = setTimeout(() => {
      if (socket.data.writer.isEnding()) return;
      this.opts.rateLimit.recordFailure(socket.data.peerIp);
      socket.data.writer.end();
    }, ms);
  }

  private clearHandshakeDeadline(socket: Socket<SessionState>): void {
    clearTimeout(socket.data.handshakeTimer);
    socket.data.handshakeTimer = undefined;
  }

  /** Routes one frame by the wire mode the connection first byte chose (D-FS-9). */
  private async dispatchFrame(socket: Socket<SessionState>, payload: Uint8Array): Promise<void> {
    const state = socket.data;
    if (state.mode === "unknown") {
      const first = payload[0];
      if (first === V2_FIRST_BYTE) state.mode = "v2";
      else {
        // The removed v1 wire (FS3): no reply (it would tell a prober which side said no), a counted
        // failure, and the owner is told which address to upgrade.
        if (first === OLD_WIRE_FIRST_BYTE) this.opts.onOldWireRefused?.(state.peerIp);
        this.opts.rateLimit.recordFailure(state.peerIp);
        state.writer.end();
        return;
      }
    }
    if (state.v2 !== undefined) await this.handleV2Record(socket, state.v2, payload);
    else if (state.pair !== undefined) this.handlePairMessage3(socket, payload);
    else if (isPairFirstFrame(payload)) this.handlePairFirstFrame(socket, payload);
    else this.handleV2Handshake(socket, payload);
  }

  /** Appends `chunk` to the session buffer; `false` (session ended) when it would exceed the cap. */
  private appendChunk(socket: Socket<SessionState>, chunk: Uint8Array): boolean {
    const prev = socket.data.buffer;
    if (prev.length + chunk.length > MAX_PENDING_BYTES) {
      socket.data.writer.end();
      return false;
    }
    const merged = new Uint8Array(prev.length + chunk.length);
    merged.set(prev, 0);
    merged.set(chunk, prev.length);
    socket.data.buffer = merged;
    return true;
  }

  /**
   * Removes and returns the next complete frame's payload from a buffer holding at least its
   * 4-byte length prefix. `undefined` when the frame is not complete yet, or when its declared
   * length is over the cap — then the session is ended (and a handshake failure recorded).
   */
  private takeFrame(socket: Socket<SessionState>): Uint8Array | undefined {
    const view = new DataView(
      socket.data.buffer.buffer,
      socket.data.buffer.byteOffset,
      socket.data.buffer.byteLength,
    );
    const length = view.getUint32(0, false);
    const cap = this.frameCap(socket.data);
    if (length > cap) {
      if (socket.data.v2 === undefined) {
        this.opts.rateLimit.recordFailure(socket.data.peerIp);
      }
      socket.data.writer.end();
      return undefined;
    }
    if (socket.data.buffer.length < 4 + length) return undefined;
    const payload = socket.data.buffer.slice(4, 4 + length);
    socket.data.buffer = socket.data.buffer.slice(4 + length);
    return payload;
  }

  /** The largest frame a connection may declare: 4,096 until its handshake is done, then a record. */
  private frameCap(state: SessionState): number {
    return state.v2 === undefined ? MAX_HANDSHAKE_FRAME : MAX_RECORD_FRAME;
  }

  /**
   * The v2 handshake as ORDERED steps (spec 5.3); each step is a visible line, because the order is
   * the security argument: nothing is computed for a locked-out address, nothing is answered to a
   * message that does not open or to an unknown sender, and the ratchet is written before the peer
   * is told the session exists.
   */
  private handleV2Handshake(socket: Socket<SessionState>, firstFrameBody: Uint8Array): void {
    const ip = socket.data.peerIp;
    // 1. rate limiter, before any DH: a locked-out address gets no bytes back.
    if (!this.opts.rateLimit.checkAllowed(ip)) {
      socket.data.writer.end();
      return;
    }
    // 2. open message 1: a bad header or a message that does not open closes silently, counted.
    let handshake: ReturnType<typeof openResponderHandshake>;
    try {
      handshake = openResponderHandshake(firstFrameBody, { s: this.opts.hostKeypair });
    } catch {
      this.opts.rateLimit.recordFailure(ip);
      socket.data.writer.end();
      return;
    }
    // 3. the decrypted initiator static key must belong to a known peer (anyone can build a valid
    //    message 1 under their own key; this lookup is what rejects an unknown sender).
    const match = this.lookupPeer(handshake.remoteStatic);
    if (match === "error") {
      socket.data.writer.end();
      return;
    }
    if (!match) {
      this.opts.rateLimit.recordFailure(ip);
      socket.data.writer.end();
      return;
    }
    // 4. the ratchet write, then message 2, then the session becomes live.
    let peerMatch = match;
    if (match.protoVersion !== 2) {
      try {
        this.opts.onPeerNegotiated?.(handshake.remoteStatic);
      } catch {
        socket.data.writer.end();
        return;
      }
      peerMatch = { ...match, protoVersion: 2 };
    }
    let accepted: ReturnType<typeof handshake.accept>;
    try {
      accepted = handshake.accept();
    } catch {
      this.opts.rateLimit.recordFailure(ip);
      socket.data.writer.end();
      return;
    }
    writeFramedBytes(socket.data.writer, accepted.message2);
    socket.data.peerMatch = peerMatch;
    socket.data.remoteStatic = handshake.remoteStatic;
    socket.data.v2 = accepted.session;
    this.clearHandshakeDeadline(socket);
    this.opts.onPeerSession?.(handshake.remoteStatic);
  }

  /**
   * `isKnownPeer`, failing closed: a store that throws (an unreadable database) ends this socket
   * rather than rejecting the drain task, which nothing awaits and would take the gateway down.
   */
  private lookupPeer(pubkey: Uint8Array): LanPeerMatch | null | "error" {
    try {
      return this.opts.isKnownPeer(pubkey);
    } catch (e) {
      const what = e instanceof Error ? e.name : typeof e;
      const warn = this.opts.warn ?? ((m: string) => process.stderr.write(`${m}\n`));
      warn(`[lan] the pairing store lookup failed (${what}); the connection was closed`);
      return "error";
    }
  }

  /** FS2: a pairing first frame (XXpsk0); `lan-pair-server.ts` holds the ordered steps. */
  private handlePairFirstFrame(socket: Socket<SessionState>, body: Uint8Array): void {
    pairHandleFirstFrame(socket.data, this.opts, body);
  }

  /** FS2: message 3 of a pairing; ends the socket whatever the outcome. */
  private handlePairMessage3(socket: Socket<SessionState>, frame: Uint8Array): void {
    pairHandleMessage3(socket.data, this.opts, frame);
    this.clearHandshakeDeadline(socket);
  }

  /**
   * One v2 record. A record that does not open (a replayed request, a corrupted one) ends the session
   * and is a counted failure for the address (D-FS-14); the method denylist still runs before
   * `onMessage`. The pairing is re-checked first, on every record: authorization is never only what
   * the handshake found, so a peer unpaired mid-session is cut off before anything is dispatched.
   */
  private async handleV2Record(
    socket: Socket<SessionState>,
    session: Session,
    record: Uint8Array,
  ): Promise<void> {
    const cached = socket.data.peerMatch;
    const remoteStatic = socket.data.remoteStatic;
    const live = remoteStatic === undefined ? null : this.lookupPeer(remoteStatic);
    if (cached === undefined || live === null || live === "error") {
      socket.data.writer.end();
      return;
    }
    // The live store decides who the peer is and whether it may write; the session keeps the
    // protocol it completed (the ratchet was written at the handshake).
    const peer: LanPeerMatch = { ...live, protoVersion: cached.protoVersion };
    let message: Uint8Array | undefined;
    try {
      message = session.openRecord(record);
    } catch {
      this.opts.rateLimit.recordFailure(socket.data.peerIp);
      socket.data.writer.end();
      return;
    }
    if (message === undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(message));
    } catch {
      socket.data.writer.end();
      return;
    }
    // `null` and every other non-object parse fine and must not reach a field read.
    const request = parsed as { id?: string | number; method?: unknown; params?: unknown } | null;
    if (typeof request !== "object" || request === null || typeof request.method !== "string") {
      socket.data.writer.end();
      return;
    }
    const { id, method, params } = request;
    const response = await this.answerRpc(id, method, params, peer, socket.data.gone.signal);
    this.writeV2Reply(socket, session, response);
  }

  private async answerRpc(
    id: string | number | undefined,
    method: string,
    params: unknown,
    peer: LanPeerMatch,
    gone: AbortSignal,
  ): Promise<{
    id: string | number | undefined;
    result?: unknown;
    error?: { code: string; message: string };
  }> {
    try {
      checkLanMethodAllowed(method, peer);
      // I69: a peer's request that holds a decoy is refused unexplained; `writeV2Reply` takes one out of any answer.
      if (caughtHoneytoken(params, "peer", method)) {
        return { id, error: { code: "ERR_INTERNAL", message: "Internal error" } };
      }
      return { id, result: await this.opts.onMessage(method, params, peer, gone) };
    } catch (err) {
      if (err instanceof LanError) {
        return { id, error: { code: `ERR_${String(err.rpcCode)}`, message: err.message } };
      }
      const e = err as { code?: string; message?: string };
      return { id, error: { code: e.code ?? "ERR_INTERNAL", message: e.message ?? String(err) } };
    }
  }

  private writeV2Reply(socket: Socket<SessionState>, session: Session, reply: object): void {
    // I69: the id and an error can quote the request. Who a ticket is assigned to stays on this computer.
    const response = withoutAssigneeIds(redactHoneytokensIn(reply));
    let bytes = new TextEncoder().encode(JSON.stringify(response));
    if (bytes.length > MAX_LOGICAL_MESSAGE) {
      const { id } = response as { id?: string | number };
      bytes = new TextEncoder().encode(
        JSON.stringify({ id, error: { code: "ERR_REPLY_TOO_LARGE", message: "reply too large" } }),
      );
    }
    for (const record of session.sealMessage(bytes)) writeFramedBytes(socket.data.writer, record);
  }
}
