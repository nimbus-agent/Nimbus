import { afterEach, beforeEach } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import net from "node:net";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import type { IPCServer } from "../../types.ts";

export function testListenPath(): string {
  if (platform() === "win32") {
    return String.raw`\\.\pipe\nimbus-server-dispatch-${randomUUID()}`;
  }
  return join(mkdtempSync(join(tmpdir(), "nimbus-srv-d-")), "s.sock");
}

function appendAndTakeFirstLine(buffer: string, chunk: string): { next: string; line?: string } {
  const combined = buffer + chunk;
  const nl = combined.indexOf("\n");
  if (nl < 0) {
    return { next: combined };
  }
  return { next: combined.slice(nl + 1), line: combined.slice(0, nl) };
}

export async function exchangeFirstNdjsonLine(
  listenPath: string,
  lineToWrite: string,
): Promise<string> {
  if (platform() === "win32") {
    return await new Promise<string>((resolve, reject) => {
      let buf = "";
      const sock = net.createConnection(listenPath);
      sock.on("connect", () => {
        sock.write(lineToWrite);
      });
      sock.on("data", (b: Buffer) => {
        const { next, line } = appendAndTakeFirstLine(buf, b.toString("utf8"));
        buf = next;
        if (line !== undefined) {
          resolve(line);
          sock.end();
        }
      });
      sock.on("error", reject);
    });
  }

  return await new Promise<string>((resolve, reject) => {
    let buf = "";
    Bun.connect({
      unix: listenPath,
      socket: {
        open(socket) {
          socket.write(lineToWrite);
        },
        data(socket, chunk: Uint8Array) {
          const { next, line } = appendAndTakeFirstLine(buf, new TextDecoder().decode(chunk));
          buf = next;
          if (line !== undefined) {
            resolve(line);
            socket.end();
          }
        },
        error() {
          reject(new Error("socket error"));
        },
      },
    }).catch(reject);
  });
}

/** The state and hooks each file's "createIpcServer — RPC dispatch arms" block starts with. Call it once, first in the block. */
export function setupDispatchServer() {
  let server: IPCServer | undefined;

  let listenPath: string;

  beforeEach(() => {
    listenPath = testListenPath();
  });

  afterEach(async () => {
    if (server !== undefined) {
      try {
        await server.stop();
      } catch {
        /* ignore */
      }
      server = undefined;
    }
  });

  return {
    get server() {
      return server;
    },
    set server(value: typeof server) {
      server = value;
    },
    get listenPath() {
      return listenPath;
    },
  };
}
