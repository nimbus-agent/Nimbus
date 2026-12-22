import type { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { deferred, openSockets } from "../../testing/server-connections.test-helpers.ts";
import type { IPCServer } from "../../types.ts";
import { ClientKindStore } from "../client-kind.ts";

/** Records the ids the server forgets — i.e. the moment it disposed a client's session. */
export class ObservedKinds extends ClientKindStore {
  readonly disposed = deferred<string>();
  override forget(clientId: string): void {
    super.forget(clientId);
    this.disposed.resolve(clientId);
  }
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupServerConnectionsTests() {
  const servers: IPCServer[] = [];

  const openDbs: Database[] = [];

  const dirs: string[] = [];

  afterEach(async () => {
    for (const sock of openSockets.splice(0)) sock.destroy();
    for (const server of servers.splice(0)) await server.stop();
    for (const db of openDbs.splice(0)) db.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  function listenPath(): string {
    return platform() === "win32"
      ? String.raw`\\.\pipe\nimbus-srv-disconnect-` + randomUUID()
      : join(tempDir("nimbus-srv-disc-"), "s.sock");
  }

  return { servers, openDbs, tempDir, listenPath };
}
