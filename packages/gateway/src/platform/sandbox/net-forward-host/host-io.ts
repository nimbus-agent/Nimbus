/** The production `resolve` and `connect`. Nothing here decides which address may be dialled. */

import { lookup } from "node:dns/promises";
import type { NetSocketHandlers, NetSocketLike } from "./types.ts";

/** The production `resolve`: every address the host's own resolver returns. */
export async function resolveOnHost(host: string): Promise<string[]> {
  const answers = await lookup(host, { all: true });
  return answers.map((answer) => answer.address);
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
    write: (data) => socket.write(data),
    shutdownWrite: () => socket.shutdown(),
    close: () => socket.end(),
    pause: () => socket.pause(),
    resume: () => socket.resume(),
    setHandlers(next) {
      handlers = next;
      for (const event of missed.splice(0)) event(next);
    },
  };
}
