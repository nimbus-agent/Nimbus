import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertVaultFolder,
  SEALED_FILE,
  SealedFileVault,
  sealedVaultExists,
} from "./sealed-file-vault.ts";
import { acquireStoreLock, type StoreLock } from "./store-lock.ts";

const POSIX = process.platform !== "win32";
let dir: string;
let lock: StoreLock;
const raw = new Uint8Array(randomBytes(32));
/** `open` clears the key it is given, so each call gets a copy. */
const key = (): Uint8Array => raw.slice();

beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), "nimbus-sealed-"));
  lock = acquireStoreLock(dir);
});
afterEach(() => {
  lock.release();
  fs.rmSync(dir, { recursive: true, force: true });
});

function fresh(): SealedFileVault {
  SealedFileVault.create(dir, key(), lock);
  return SealedFileVault.open(dir, key(), lock);
}

describe("SealedFileVault", () => {
  test("set, get, list and delete, and all of it is there on the next open", async () => {
    const v = fresh();
    await v.set("github.pat", "one");
    await v.set("slack.token", "two");
    await v.delete("slack.token");
    await v.delete("never.there");
    const again = SealedFileVault.open(dir, key(), lock);
    expect(await again.get("github.pat")).toBe("one");
    expect(await again.get("slack.token")).toBeNull();
    expect(await again.listKeys()).toEqual(["github.pat"]);
    expect(await again.listKeys("slack.")).toEqual([]);
  });

  test("overlapping changes are all kept", async () => {
    const v = fresh();
    const keys = Array.from({ length: 25 }, (_, i) => `svc.k${String(i)}`);
    await Promise.all(keys.map((k) => v.set(k, k)));
    expect(await SealedFileVault.open(dir, key(), lock).listKeys("svc.")).toHaveLength(25);
  });

  test("a malformed key is refused before anything is written", async () => {
    const v = fresh();
    const before = fs.readFileSync(join(dir, SEALED_FILE), "utf8");
    await expect(v.set("Bad Key", "x")).rejects.toThrow("Invalid vault key format");
    await expect(v.get("Bad Key")).rejects.toThrow("Invalid vault key format");
    await expect(v.delete("Bad Key")).rejects.toThrow("Invalid vault key format");
    expect(fs.readFileSync(join(dir, SEALED_FILE), "utf8")).toBe(before);
  });

  test("a write that fails changes neither the file nor memory, and later ones work", async () => {
    const v = fresh();
    await v.set("github.pat", "old");
    const rename = spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("disk says no");
    });
    try {
      await expect(v.set("github.pat", "new-secret")).rejects.toThrow("disk says no");
    } finally {
      rename.mockRestore();
    }
    expect(await v.get("github.pat")).toBe("old");
    expect(fs.existsSync(join(dir, `${SEALED_FILE}.tmp`))).toBe(false);
    const full = spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
      throw new Error("ENOSPC");
    });
    try {
      await expect(v.set("github.pat", "new-secret")).rejects.toThrow("ENOSPC");
    } finally {
      full.mockRestore();
    }
    expect(await v.get("github.pat")).toBe("old");
    expect(fs.existsSync(join(dir, `${SEALED_FILE}.tmp`))).toBe(false);
    await v.set("slack.token", "after");
    const again = SealedFileVault.open(dir, key(), lock);
    expect(await again.get("github.pat")).toBe("old");
    expect(await again.get("slack.token")).toBe("after");
  });

  test.skipIf(!POSIX)("a repeat after a failed folder sync finishes the sync first", async () => {
    const v = fresh();
    const real = fs.fsyncSync;
    let failing = true;
    let folderSyncs = 0;
    const sync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      if (fs.fstatSync(fd).isDirectory()) {
        folderSyncs += 1;
        if (failing) throw new Error("EIO");
      }
      real(fd);
    });
    try {
      await expect(v.set("github.pat", "new")).rejects.toThrow("EIO");
      await expect(v.set("github.pat", "new")).rejects.toThrow("EIO");
      failing = false;
      await v.set("github.pat", "new");
      expect(folderSyncs).toBe(3);
      await v.set("github.pat", "new");
      expect(folderSyncs).toBe(3);
    } finally {
      sync.mockRestore();
    }
  });

  test.skipIf(!POSIX)("a FIFO in the store's place is refused, not waited for", () => {
    Bun.spawnSync({ cmd: ["mkfifo", "-m", "600", join(dir, SEALED_FILE)], env: process.env });
    expect(() => SealedFileVault.open(dir, key(), lock)).toThrow(/not a regular file/);
  });

  test("a missing vault folder is named as such", () => {
    expect(() => assertVaultFolder(join(dir, "absent"))).toThrow(/does not exist/);
  });

  test("create never replaces a store", async () => {
    await fresh().set("github.pat", "keep");
    expect(() => SealedFileVault.create(dir, key(), lock)).toThrow(/EEXIST/);
    expect(await SealedFileVault.open(dir, key(), lock).get("github.pat")).toBe("keep");
    expect(fs.existsSync(join(dir, `${SEALED_FILE}.tmp`))).toBe(false);
  });

  test("a missing store and a wrong key both refuse, and the key is cleared", () => {
    expect(sealedVaultExists(dir)).toBe(false);
    expect(() => SealedFileVault.open(dir, key(), lock)).toThrow(/there is none/);
    SealedFileVault.create(dir, key(), lock);
    const wrong = new Uint8Array(randomBytes(32));
    expect(() => SealedFileVault.open(dir, wrong, lock)).toThrow(/did not open/);
    expect(wrong.every((b) => b === 0)).toBe(true);
  });

  test("a second holder of the store is refused until the first lets go", async () => {
    const v = fresh();
    expect(() => acquireStoreLock(dir)).toThrow(/Another Nimbus gateway/);
    await v.close();
    acquireStoreLock(dir).release();
  });

  test.skipIf(!POSIX)("the file is 0600, and wider modes or a link are refused", () => {
    fresh();
    const path = join(dir, SEALED_FILE);
    expect(fs.statSync(path).mode & 0o777).toBe(0o600);
    fs.chmodSync(path, 0o640);
    expect(() => SealedFileVault.open(dir, key(), lock)).toThrow(/other users/);
    fs.chmodSync(path, 0o600);
    fs.chmodSync(dir, 0o755);
    expect(() => SealedFileVault.open(dir, key(), lock)).toThrow(/vault folder/);
    fs.chmodSync(dir, 0o700);
    fs.renameSync(path, join(dir, "real"));
    fs.symlinkSync(join(dir, "real"), path);
    expect(() => SealedFileVault.open(dir, key(), lock)).toThrow(/ELOOP/);
  });
});
