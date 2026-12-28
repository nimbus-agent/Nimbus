import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { SealedFileVault } from "./sealed-file-vault.ts";
import { acquireStoreLock } from "./store-lock.ts";

const KEY = new Uint8Array(32).fill(7);
const moduleUrl = (f: string): string =>
  JSON.stringify(pathToFileURL(join(import.meta.dir, f)).href);

/** Another process that opens the store, says so, then writes without pause until it is killed. */
const WRITER = `
  const { SealedFileVault } = await import(${moduleUrl("sealed-file-vault.ts")});
  const { acquireStoreLock } = await import(${moduleUrl("store-lock.ts")});
  const dir = process.argv.at(-1);
  const v = SealedFileVault.open(dir, new Uint8Array(32).fill(7), acquireStoreLock(dir));
  await v.set("count.n", "0");
  console.log("ready");
  for (let i = 1; ; i++) await v.set("count.n", String(i).padEnd(4000, "."));
`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-sealed-proc-"));
  const lock = acquireStoreLock(dir);
  SealedFileVault.create(dir, KEY.slice(), lock);
  lock.release();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a second process is refused while one writes, and a kill leaves a store that opens", async () => {
  for (let round = 0; round < 5; round += 1) {
    const child = Bun.spawn({
      cmd: [process.execPath, "-e", WRITER, dir],
      stdout: "pipe",
      stderr: "inherit",
      windowsHide: true,
    });
    const reader = child.stdout.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
      expect(() => acquireStoreLock(dir)).toThrow(/Another Nimbus gateway/);
      await Bun.sleep(20 + round * 13);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      await reader.cancel();
    }
    // The kernel dropped the dead process's lock, and the file is one whole version.
    const lock = acquireStoreLock(dir);
    try {
      const v = SealedFileVault.open(dir, KEY.slice(), lock);
      expect(await v.get("count.n")).toMatch(/^\d+\.*$/);
      await v.set("after.kill", String(round));
    } finally {
      lock.release();
    }
  }
}, 60_000);
