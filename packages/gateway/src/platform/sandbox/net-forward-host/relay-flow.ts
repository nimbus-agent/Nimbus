/** One write direction of a relay: what a socket did not accept yet, and when to stop reading. */

import type { ByteSocket } from "./types.ts";

export const HIGH_WATER_BYTES = 1024 * 1024;

/** One write direction. Bun's sockets do not buffer: what `write` does not accept stays here. */
export class Outbox {
  private readonly queue: Uint8Array[] = [];
  private broken = false;
  bytes = 0;

  constructor(
    private readonly to: ByteSocket,
    private readonly onSent: (n: number) => void,
    private readonly onBroken: () => void,
  ) {}

  private write(chunk: Uint8Array): number {
    const n = this.to.write(chunk);
    if (n < 0) {
      this.clear();
      this.broken = true;
      this.onBroken();
      return 0;
    }
    this.onSent(n);
    return n;
  }

  send(chunk: Uint8Array): void {
    const sent = this.queue.length === 0 ? this.write(chunk) : 0;
    if (this.broken || sent >= chunk.length) return;
    this.queue.push(new Uint8Array(chunk.subarray(sent)));
    this.bytes += chunk.length - sent;
  }

  flush(): void {
    let head = this.queue[0];
    while (head !== undefined) {
      const n = this.write(head);
      if (this.broken) return;
      this.bytes -= n;
      if (n < head.length) {
        this.queue[0] = head.subarray(n);
        return;
      }
      this.queue.shift();
      head = this.queue[0];
    }
  }

  clear(): void {
    this.queue.length = 0;
    this.bytes = 0;
  }
}

/** Bytes travelling one way through a relay, and how far that way has shut down. */
export type Direction = {
  from: ByteSocket;
  to: ByteSocket;
  out: Outbox;
  fromEof: boolean;
  finSent: boolean;
  paused: boolean;
};

/** Queues a chunk toward `d.to`, and stops reading `d.from` once too much is waiting. */
export function pump(d: Direction, chunk: Uint8Array): void {
  if (d.finSent) return; // the far side is gone, so there is nowhere for this to go
  d.out.send(chunk);
  if (d.out.bytes > HIGH_WATER_BYTES && !d.paused) {
    d.paused = true;
    d.from.pause();
  }
}

export function resumeIfRoom(d: Direction): void {
  if (d.paused && d.out.bytes <= HIGH_WATER_BYTES) {
    d.paused = false;
    d.from.resume();
  }
}
