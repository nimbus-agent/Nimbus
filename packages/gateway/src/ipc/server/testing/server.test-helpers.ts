import { afterEach, beforeEach } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import type { IPCServer } from "../../types.ts";

export { exchangeFirstNdjsonLine } from "../../testing/ipc.test-helpers.ts";

export function testListenPath(): string {
  if (platform() === "win32") {
    return String.raw`\\.\pipe\nimbus-server-dispatch-${randomUUID()}`;
  }
  return join(mkdtempSync(join(tmpdir(), "nimbus-srv-d-")), "s.sock");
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
