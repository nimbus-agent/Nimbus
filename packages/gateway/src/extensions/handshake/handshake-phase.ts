/**
 * The handshake phase of the `__nimbus-handshake` role, as pure orchestration over callbacks: no
 * streams, no process, no clock beyond one timer. The process around it (`handshake-process.ts`)
 * adapts a real child and real stdio to {@link HandshakePhaseIo}; the tests drive it with a fake.
 *
 * The order is the spec's (nimbus-sdk docs/spec/negotiation/v1/contract-version.md §5): the
 * gateway's hello is written BEFORE a single child byte is read, because both peers announce
 * unprompted and waiting for the other's first would deadlock two conforming peers.
 *
 * Every way the wait can end without a hello line (child end, parent end, a stop request, the
 * timeout, a held-stdin overflow, a write that throws) is §7.3's absent hello, so all of them
 * refuse `no-common-version`. Parent end and a stop request end the wait AT ONCE rather than
 * running out the timeout: nobody is left to hand the connector's answers to. Those two are also
 * {@link HandshakePhaseResult.abandoned}: the gateway ended the wait, so no reader is left either.
 */
import {
  decideHello,
  gatewayHelloBytes,
  type HandshakeRefusal,
  HELD_STDIN_MAX_BYTES,
  HelloScanner,
} from "./handshake-protocol.ts";

export interface HandshakePhaseIo {
  /** Write to the child's stdin. May throw (`EPIPE` on a child that is already gone). */
  writeChild(b: Uint8Array): void;
  /** Subscribe to the child's stdout; the returned function unsubscribes (and pauses the source). */
  onChildData(cb: (b: Uint8Array) => void): () => void;
  /** Subscribe to the role's own stdin; the returned function unsubscribes (and pauses the source). */
  onParentData(cb: (b: Uint8Array) => void): () => void;
  readonly childEnded: Promise<void>;
  readonly parentEnded: Promise<void>;
  readonly stopRequested: Promise<void>;
}

export interface HandshakePhaseResult {
  readonly outcome: { ok: true; version: string } | { ok: false; reason: HandshakeRefusal };
  /** Child-stdout bytes after the hello's LF, verbatim. Empty on a refusal. */
  readonly childRest: Uint8Array;
  /** Role-stdin bytes that arrived during the phase, in order. */
  readonly heldParentIn: Uint8Array;
  /**
   * True when the gateway's side ended the wait (parent end or a stop request), not the child. The
   * gateway may already have dropped this spawn's reason-file reader (`forgetService`), so a file
   * written now would be left behind; the role skips it, and the refusal is the stderr line alone.
   */
  readonly abandoned: boolean;
}

const EMPTY = new Uint8Array(0);

function concat(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

export function runHandshakePhase(
  io: HandshakePhaseIo,
  opts: { declared: readonly string[]; local: readonly string[]; timeoutMs: number },
): Promise<HandshakePhaseResult> {
  return new Promise((resolve) => {
    let decided = false;
    // Incremental, and it copies what it keeps: each child chunk is scanned once, and what is held
    // between chunks is bounded by the pre-hello cap (handshake-protocol.ts).
    const scanner = new HelloScanner();
    const held: Uint8Array[] = [];
    let heldBytes = 0;
    let unsubChild: (() => void) | undefined;
    let unsubParent: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    // Both listeners are dropped HERE, synchronously inside whichever callback decides, so not one
    // byte more reaches a buffer once the outcome is fixed: the process pauses each source in its
    // unsubscribe and takes over the bytes that follow.
    const decide = (
      outcome: HandshakePhaseResult["outcome"],
      childRest: Uint8Array,
      abandoned = false,
    ): void => {
      if (decided) return;
      decided = true;
      unsubChild?.();
      unsubParent?.();
      if (timer !== undefined) clearTimeout(timer);
      const heldParentIn = concat(held, heldBytes);
      // The pending end/stop promises keep this closure alive for the whole session: drop the
      // original chunks now that their bytes are copied out.
      held.length = 0;
      resolve({ outcome, childRest, heldParentIn, abandoned });
    };
    const refuseAbsent = (): void => decide({ ok: false, reason: "no-common-version" }, EMPTY);
    const abandon = (): void => decide({ ok: false, reason: "no-common-version" }, EMPTY, true);

    try {
      io.writeChild(gatewayHelloBytes(opts.local));
    } catch {
      // A child that is gone before reading our hello cannot answer it.
      refuseAbsent();
      return;
    }

    timer = setTimeout(refuseAbsent, opts.timeoutMs);
    // The parent hold is in place BEFORE the child can decide: a source may deliver inline while
    // subscribing, and a client request already buffered on stdin must be held, not dropped by a
    // success the child reached first.
    const parent = io.onParentData((b) => {
      if (decided) return;
      if (heldBytes + b.length > HELD_STDIN_MAX_BYTES) {
        refuseAbsent();
        return;
      }
      held.push(b.slice());
      heldBytes += b.length;
    });
    if (decided) {
      parent();
      return;
    }
    unsubParent = parent;

    const child = io.onChildData((b) => {
      if (decided) return;
      const scan = scanner.push(b);
      if (scan.kind === "need-more") return;
      if (scan.kind === "too-long") {
        decide({ ok: false, reason: "not-json" }, EMPTY);
        return;
      }
      const outcome = decideHello(scan.line, opts.declared, opts.local);
      decide(outcome, outcome.ok ? scan.rest : EMPTY);
    });
    // A source may deliver while subscribing; if that decided, the listener is dropped now.
    if (decided) child();
    else unsubChild = child;

    void io.childEnded.then(refuseAbsent);
    void io.parentEnded.then(abandon);
    void io.stopRequested.then(abandon);
  });
}
