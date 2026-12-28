import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";
import { setupDb } from "../embedding/embedding-worker-db.ts";
import {
  describeCompaction,
  runDbCompactRole,
  volumeOf,
  whileNoGatewayRuns,
} from "./db-compact-role.ts";
import type { PlatformFolders } from "./paths.ts";

let dir: string;
let socketPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nc-"));
  socketPath =
    process.platform === "win32"
      ? String.raw`\\.\pipe\nimbus-compact-test-${crypto.randomUUID()}`
      : join(dir, "g.sock");
});
afterEach(() => rmDirWithRetry(dir));

const listening = () =>
  new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(socketPath, () => resolve(server));
  });
const closed = (server: ReturnType<typeof createServer>) =>
  new Promise<void>((done) => server.close(() => done()));

test("while a gateway answers on the socket the work does not start", async () => {
  const gateway = await listening();
  let ran = false;
  await expect(
    whileNoGatewayRuns(socketPath, () => {
      ran = true;
    }),
  ).rejects.toMatchObject({ code: "EADDRINUSE" });
  expect(ran).toBe(false);
  await closed(gateway);
});

test("the socket is held during the work and free after it, also when the work fails", async () => {
  let second: Promise<unknown> | undefined;
  expect(
    await whileNoGatewayRuns(socketPath, () => {
      second = listening().then(closed, (err: { code?: string }) => err.code);
      return "done";
    }),
  ).toBe("done");
  await second;
  await expect(
    whileNoGatewayRuns(socketPath, () => {
      throw new Error("no space");
    }),
  ).rejects.toThrow("no space");
  await closed(await listening());
  expect(readdirSync(dir)).toEqual([]);
});

test("volumes: two folders on one disk have one id, a missing folder has none", () => {
  const here = volumeOf(dir);
  expect(here?.free).toBeGreaterThan(0);
  expect(volumeOf(tmpdir())?.id).toBe(here?.id ?? -1);
  expect(volumeOf(join(dir, "none"))).toBeUndefined();
});

test("what the owner reads", () => {
  const MB = 1024 ** 2;
  expect(
    describeCompaction({ before: 1216 * MB, after: 700 * MB, searchIndexRebuilt: false }),
  ).toBe("The database is 700 MB now; it was 1216 MB.");
  expect(describeCompaction({ before: MB, after: MB, searchIndexRebuilt: true })).toBe(
    "The database is 1 MB. There was no empty space to give back. The text search index did not match the items, so it was built again.",
  );
});

/** Runs the role on the folders of this test and gives what it said and its exit code. */
async function run(): Promise<{ code: number; said: string[] }> {
  const said: string[] = [];
  const folders: PlatformFolders = {
    runtimeDir: dir,
    baseConfigDir: dir,
    configDir: dir,
    dataDir: dir,
    logDir: dir,
    socketPath,
    extensionsDir: dir,
    tempDir: dir,
    sandboxDir: dir,
  };
  const code = await runDbCompactRole(folders, (stream, line) => said.push(`${stream}: ${line}`));
  return { code, said };
}

test("the role compacts the database of the profile", async () => {
  setupDb(join(dir, "nimbus.db")).close();
  const { code, said } = await run();
  expect(said).toHaveLength(2);
  expect(said[0]).toStartWith("stdout: Compacting the database.");
  expect(said[1]).toStartWith("stdout: The database is ");
  expect(code).toBe(0);
});

test("the role refuses without a database, with a newer one, and while a gateway runs", async () => {
  expect(await run()).toEqual({
    code: 1,
    said: [`stderr: There is no database yet (${join(dir, "nimbus.db")}).`],
  });
  expect(readdirSync(dir)).not.toContain("nimbus.db");

  setupDb(join(dir, "nimbus.db")).close();
  const gateway = await listening();
  const busy = await run();
  expect(busy.code).toBe(1);
  expect(busy.said).toHaveLength(1);
  expect(busy.said[0]).toContain("Another Nimbus gateway is already running for this profile");
  await closed(gateway);

  const db = new Database(join(dir, "nimbus.db"));
  db.run("PRAGMA user_version = 99999");
  db.close();
  const newer = await run();
  expect(newer.code).toBe(1);
  expect(newer.said[0]).toMatch(/^stderr: .*newer/s);
});
