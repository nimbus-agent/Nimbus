import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import net from "node:net";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";

export function appendAndTakeFirstLine(
  buffer: string,
  chunk: string,
): { next: string; line?: string } {
  const combined = buffer + chunk;
  const nl = combined.indexOf("\n");
  if (nl < 0) {
    return { next: combined };
  }
  return { next: combined.slice(nl + 1), line: combined.slice(0, nl) };
}

export function testListenPath(): string {
  if (platform() === "win32") {
    return String.raw`\\.\pipe\nimbus-ipc-test-${randomUUID()}`;
  }
  return join(mkdtempSync(join(tmpdir(), "nimbus-ipc-")), "sock");
}

export function jsonRpcNdjsonLine(method: string, id: number, params?: unknown): string {
  const body: Record<string, unknown> = {
    jsonrpc: "2.0",
    id,
    method,
  };
  if (params !== undefined) {
    body["params"] = params;
  }
  return `${JSON.stringify(body)}\n`;
}

/**
 * Speaks first, as every client does, and waits for the answer: the named pipe gives a connection
 * that says nothing no session.
 */
export async function pingFirst(sock: net.Socket): Promise<void> {
  await new Promise<void>((resolve) => {
    let buf = "";
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString("utf8");
      if (!buf.includes("\n")) return;
      sock.off("data", onData);
      resolve();
    };
    sock.on("data", onData);
    sock.write(jsonRpcNdjsonLine("gateway.ping", 1));
  });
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

export async function rpcCall(
  listenPath: string,
  method: string,
  params: unknown,
): Promise<string> {
  return exchangeFirstNdjsonLine(listenPath, jsonRpcNdjsonLine(method, 42, params));
}
