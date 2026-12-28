import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";
import { describeCompaction, volumeOf, whileNoGatewayRuns } from "./db-compact-role.ts";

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
