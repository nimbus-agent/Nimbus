import { existsSync, statfsSync, statSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";

import { type CompactReport, compactDatabase, sqliteTempDir, type Volume } from "../db/compact.ts";
import { LocalIndex } from "../index/local-index.ts";
import { refuseNewerIndexFile } from "../index/migrations/schema-refusal.ts";
import {
  chmodListenSocketBestEffort,
  ensureListenFolderPrivate,
  removeStaleUnixSocketIfPresent,
} from "../ipc/server/socket-listeners.ts";
import { registerListener } from "../locality/listener-registry.ts";
import { openPlatformProfile, type PlatformFolders } from "./paths.ts";
import { explainStartFailure } from "./start-failure.ts";

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
}

/**
 * Runs `work` while holding the gateway's own socket: it refuses while a gateway of this profile runs, and
 * one that is started meanwhile stops with "already running". A client that connects is hung up on.
 */
export async function whileNoGatewayRuns<T>(socketPath: string, work: () => T): Promise<T> {
  const server = createServer((socket) => socket.destroy());
  if (process.platform !== "win32") {
    ensureListenFolderPrivate(socketPath, process.platform);
    await removeStaleUnixSocketIfPresent(socketPath);
  }
  await listen(server, socketPath);
  const unregister = registerListener(() => ({ name: "ipc", address: socketPath, loopback: true }));
  try {
    if (process.platform !== "win32") chmodListenSocketBestEffort(socketPath);
    return work();
  } finally {
    unregister();
    await new Promise<void>((done) => server.close(() => done()));
  }
}

export function volumeOf(dir: string): Volume | undefined {
  try {
    const { bavail, bsize } = statfsSync(dir);
    return { id: statSync(dir).dev, free: bavail * bsize };
  } catch {
    return undefined;
  }
}

const megabytes = (bytes: number): string => `${(bytes / 1024 ** 2).toFixed(0)} MB`;

export function describeCompaction({ before, after, searchIndexRebuilt }: CompactReport): string {
  const size =
    after < before
      ? `The database is ${megabytes(after)} now; it was ${megabytes(before)}.`
      : `The database is ${megabytes(after)}. There was no empty space to give back.`;
  return searchIndexRebuilt
    ? `${size} The text search index did not match the items, so it was built again.`
    : size;
}

/**
 * The `__nimbus-db-compact` role of the gateway executable, run by `nimbus db compact`: the CLI does not
 * open the database for writing itself. Resolves with the exit code.
 */
export async function runDbCompactRole(
  folders: PlatformFolders,
  say: (stream: "stdout" | "stderr", line: string) => void,
): Promise<number> {
  try {
    const paths = openPlatformProfile(folders);
    const dbPath = join(paths.dataDir, "nimbus.db");
    if (!existsSync(dbPath)) throw new Error(`There is no database yet (${dbPath}).`);
    const report = await whileNoGatewayRuns(paths.socketPath, () => {
      refuseNewerIndexFile(dbPath, LocalIndex.SCHEMA_VERSION);
      return compactDatabase(dbPath, {
        volumeOf,
        tempDir: sqliteTempDir(),
        onStart: () =>
          say("stdout", "Compacting the database. This can take a few minutes on a large index."),
      });
    }).catch((err: unknown) => {
      throw explainStartFailure(err, paths);
    });
    say("stdout", describeCompaction(report));
    return 0;
  } catch (err) {
    say("stderr", err instanceof Error ? err.message : String(err));
    return 1;
  }
}
