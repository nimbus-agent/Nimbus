/** The forwarder host's socket seams and options: what a test fakes and production supplies. */

import type { ForwardEntry } from "./entry-plan.ts";

export type ForwardConnectionStats = {
  startedAtMs: number;
  durationMs: number;
  bytesToHost: number;
  bytesFromHost: number;
};

export type NetSocketHandlers = {
  data(chunk: Uint8Array): void;
  drain(): void;
  /** The peer sent its FIN. */
  end(): void;
  close(): void;
};

/** The direction-neutral half of a socket that the relay writes to and paces. */
export type ByteSocket = {
  /** Bytes accepted now: less than given means wait for `drain`, negative means the socket is gone. */
  write(data: Uint8Array): number;
  /** Sends FIN and keeps reading. */
  shutdownWrite(): void;
  close(): void;
  pause(): void;
  resume(): void;
};

/** What `connect` hands back. Events that fire before `setHandlers` are held and replayed. */
export interface NetSocketLike extends ByteSocket {
  setHandlers(handlers: NetSocketHandlers): void;
}

export type ForwardHostOptions = {
  socketPath: string;
  entries: readonly ForwardEntry[];
  /** Read live on every check. */
  wildcards?: readonly string[];
  resolve: (host: string) => Promise<string[]>;
  connect: (ip: string, port: number) => Promise<NetSocketLike>;
  log: (line: string) => void;
  now?: () => number;
  /** The project 6 seam. A pool slot's entry arrives with `host` set to the name the slot holds. */
  onConnectionClosed?: (e: ForwardEntry, stats: ForwardConnectionStats) => void;
  /** The project 6 seam: a name the stub refused, or a declared name with no address it may reach. */
  onRefusedName?: (name: string) => void;
  /** How long a connection may take to send a complete header (`D`: its complete datagram). */
  headerTimeoutMs?: number;
};
