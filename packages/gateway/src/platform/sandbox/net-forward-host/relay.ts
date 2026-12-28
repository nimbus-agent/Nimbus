/**
 * The two-way relay of a `T` connection, once an address `allowedAddresses` kept has been dialled.
 * It moves bytes and half-closes; it decides nothing about where they may go.
 */

import { type Conn, mergeHeld, replaceHeld } from "./connection.ts";
import { type Direction, Outbox, pump, resumeIfRoom } from "./relay-flow.ts";
import type { ByteSocket, NetSocketLike } from "./types.ts";

/** What a relay needs from the host that dialled it. */
export type RelayHooks = {
  close(conn: Conn): void;
  guarded(conn: Conn, event: () => void): void;
  /** Called once, when the connection closes, with what each way carried. */
  report(bytesToHost: number, bytesFromHost: number): void;
};

export function startRelay(hooks: RelayHooks, conn: Conn, remote: NetSocketLike): void {
  let bytesToHost = 0;
  let bytesFromHost = 0;
  const broken = (): void => hooks.close(conn);
  const direction = (from: ByteSocket, to: ByteSocket, sent: (n: number) => void): Direction => ({
    from,
    to,
    out: new Outbox(to, sent, broken),
    fromEof: false,
    finSent: false,
    paused: false,
  });
  const toHost = direction(conn.side, remote, (n) => {
    bytesToHost += n;
  });
  const fromHost = direction(remote, conn.side, (n) => {
    bytesFromHost += n;
  });
  const sendFinIfDue = (d: Direction): void => {
    if (d.fromEof && !d.finSent && d.out.bytes === 0) {
      d.finSent = true;
      d.to.shutdownWrite();
    }
    if (toHost.finSent && fromHost.finSent) hooks.close(conn);
  };
  const eof = (d: Direction): void => {
    d.fromEof = true;
    sendFinIfDue(d);
  };
  const drained = (d: Direction): void => {
    d.out.flush();
    resumeIfRoom(d);
    sendFinIfDue(d);
  };

  conn.remote = remote;
  conn.reportClosed = () => {
    hooks.report(bytesToHost, bytesFromHost);
  };
  conn.onData = (chunk) => pump(toHost, chunk);
  conn.onDrain = () => drained(fromHost);
  conn.onEnd = () => eof(toHost);
  // Once this side has sent its FIN, Bun reports the child's as `close` alone. Either way, what
  // the child already sent still reaches the host, and nothing more can reach the child.
  conn.onClose = () => {
    fromHost.out.clear();
    fromHost.finSent = true;
    eof(toHost);
  };
  const leftover = mergeHeld(conn);
  const childEnded = conn.sawEof;
  replaceHeld(conn, new Uint8Array(0));
  remote.setHandlers({
    data: (chunk) => hooks.guarded(conn, () => pump(fromHost, chunk)),
    drain: () => hooks.guarded(conn, () => drained(toHost)),
    end: () => hooks.guarded(conn, () => eof(fromHost)),
    close: () =>
      hooks.guarded(conn, () => {
        // The host is gone: nothing more can reach it, but what it sent still reaches the child.
        toHost.out.clear();
        toHost.finSent = true;
        eof(fromHost);
      }),
  });
  if (conn.closing) return;
  if (leftover.length > 0) pump(toHost, leftover);
  if (childEnded) eof(toHost);
  if (!conn.closing) conn.side.resume();
}
