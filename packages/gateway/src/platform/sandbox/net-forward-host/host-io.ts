/** The production `resolve` and `connect`. Nothing here decides which address may be dialled. */

import { lookup } from "node:dns/promises";
import type { Socket } from "bun";
import type { ByteSocket, NetSocketHandlers, NetSocketLike } from "./types.ts";

/** The production `resolve`: every address the host's own resolver returns. */
export async function resolveOnHost(host: string): Promise<string[]> {
  const answers = await lookup(host, { all: true });
  return answers.map((answer) => answer.address);
}

/** The part of a Bun socket a relay uses, on either end. */
type BunByteSocket = Pick<Socket<unknown>, "write" | "shutdown" | "end" | "pause" | "resume">;

export function byteSocketOf(socket: BunByteSocket): ByteSocket {
  return {
    write: (data) => socket.write(data),
    // With no argument this is shutdown(SHUT_WR). `shutdown(true)` is SHUT_RD on Bun 1.4,
    // the reverse of its doc comment, and `end()` closes both ways.
    shutdownWrite: () => socket.shutdown(),
    close: () => socket.end(),
    pause: () => socket.pause(),
    resume: () => socket.resume(),
  };
}

/** The production `connect`. `ip` is always an address `allowedAddresses` kept, never a name. */
export async function connectTcp(ip: string, port: number): Promise<NetSocketLike> {
  let handlers: NetSocketHandlers | null = null;
  const missed: ((h: NetSocketHandlers) => void)[] = [];
  const fire = (event: (h: NetSocketHandlers) => void): void => {
    if (handlers === null) missed.push(event);
    else event(handlers);
  };
  const socket = await Bun.connect({
    hostname: ip,
    port,
    allowHalfOpen: true,
    socket: {
      data(_socket, chunk) {
        const copy = new Uint8Array(chunk);
        fire((h) => h.data(copy));
      },
      drain() {
        fire((h) => h.drain());
      },
      end() {
        fire((h) => h.end());
      },
      close() {
        fire((h) => h.close());
      },
      error() {
        // `close` follows.
      },
    },
  });
  return {
    ...byteSocketOf(socket),
    setHandlers(next) {
      handlers = next;
      for (const event of missed.splice(0)) event(next);
    },
  };
}
