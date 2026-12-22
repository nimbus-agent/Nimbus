/** The record of one connection from the forwarder, and the bytes it holds before they are acted on. */

import type { ByteSocket, NetSocketLike } from "./types.ts";

export type Conn = {
  side: ByteSocket;
  startedAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Bytes read but not yet acted on: the header, a `D` frame, or what arrives during a dial. */
  held: Uint8Array[];
  heldBytes: number;
  dnsLength: number | null;
  onData: (chunk: Uint8Array) => void;
  onDrain: () => void;
  onEnd: () => void;
  onClose: () => void;
  sawEof: boolean;
  /** A dial in flight holds its slot even after the child hangs up, since it holds a descriptor. */
  dialing: boolean;
  closing: boolean;
  remote: NetSocketLike | null;
  reportClosed: (() => void) | null;
};

export function hold(conn: Conn, chunk: Uint8Array): void {
  conn.held.push(new Uint8Array(chunk));
  conn.heldBytes += chunk.length;
}

/** Everything held so far as one buffer, kept as one so a 1-byte writer costs no repeated copies. */
export function mergeHeld(conn: Conn): Uint8Array {
  if (conn.held.length === 1) return conn.held[0] ?? new Uint8Array(0);
  const merged = new Uint8Array(conn.heldBytes);
  let at = 0;
  for (const chunk of conn.held) {
    merged.set(chunk, at);
    at += chunk.length;
  }
  conn.held = [merged];
  return merged;
}

export function replaceHeld(conn: Conn, bytes: Uint8Array): void {
  conn.held = bytes.length === 0 ? [] : [bytes];
  conn.heldBytes = bytes.length;
}

/** One side failing to close must not stop the other side closing or the report being made. */
export function attemptClose(socket: ByteSocket | null): void {
  try {
    socket?.close();
  } catch {
    // Nothing more can be done for this socket.
  }
}

export function ignore(): void {
  // A phase with nothing to do for this event.
}
