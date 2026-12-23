import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PlatformPaths } from "../../../gateway/src/platform/paths.ts";
// Test-only: the CLI's copy of the rules is held to the gateway's own.
import { ALWAYS_BOUND_ROOTS } from "../../../gateway/src/platform/sandbox/hidden-paths.ts";
import { readMachineKey } from "../../../gateway/src/vault/sealed-file/machine-key.ts";
import { SealedFileVault } from "../../../gateway/src/vault/sealed-file/sealed-file-vault.ts";
import { acquireStoreLock } from "../../../gateway/src/vault/sealed-file/store-lock.ts";
import { keyFileProblem, SANDBOX_READABLE_ROOTS, storeProblem } from "./sealed-vault-rules.ts";

test("the folders a sandboxed connector can read are the gateway's list", () => {
  expect(SANDBOX_READABLE_ROOTS).toEqual(ALWAYS_BOUND_ROOTS);
});

describe.skipIf(process.platform === "win32")("doctor and gateway give the same verdict", () => {
  const uid = process.getuid?.() ?? -1;
  let root: string;
  let key: string;
  let paths: { configDir: string; dataDir: string };
  let vaultDir: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(join(homedir(), ".nimbus-doctor-rules-")));
    paths = { configDir: join(root, "config"), dataDir: join(root, "data") };
    vaultDir = join(paths.configDir, "vault");
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(paths.dataDir);
    fs.mkdirSync(join(root, "keys"), { mode: 0o700 });
    key = join(root, "keys", "k");
    fs.writeFileSync(key, randomBytes(32).toString("base64"), { mode: 0o600 });
    const lock = acquireStoreLock(vaultDir);
    SealedFileVault.create(vaultDir, new Uint8Array(32).fill(7), lock);
    lock.release();
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const accepts = (run: () => unknown): boolean => {
    try {
      run();
      return true;
    } catch {
      return false;
    }
  };
  function keyVerdict(path = key): string | null {
    const said = keyFileProblem(path, paths, uid);
    const gateway = accepts(() =>
      readMachineKey({ kind: "key-file", path }, paths as PlatformPaths),
    );
    expect({ path, ok: said === null }).toEqual({ path, ok: gateway });
    return said;
  }
  function storeVerdict(): string | null {
    const said = storeProblem(paths.configDir, uid);
    const gateway = accepts(() => {
      SealedFileVault.open(vaultDir, new Uint8Array(32).fill(7), { release: () => undefined });
    });
    expect(said === null).toBe(gateway);
    return said;
  }

  test("for the key file and every folder above it", () => {
    expect(keyVerdict()).toBeNull();
    fs.chmodSync(key, 0o640);
    expect(keyVerdict()).toMatch(/other users/);
    fs.chmodSync(key, 0o600);
    fs.chmodSync(join(root, "keys"), 0o777);
    expect(keyVerdict()).toMatch(/other users can write/);
    fs.chmodSync(join(root, "keys"), 0o1777);
    expect(keyVerdict()).toMatch(/other users can write/);
    fs.chmodSync(join(root, "keys"), 0o700);
    fs.chmodSync(root, 0o1777);
    expect(keyVerdict()).toBeNull();
    fs.chmodSync(root, 0o777);
    expect(keyVerdict()).toMatch(/other users can write/);
  });

  test("for links, places and things that are no file", () => {
    fs.symlinkSync(key, join(root, "link"));
    expect(keyVerdict(join(root, "link"))).toMatch(/symbolic link/);
    fs.symlinkSync(join(root, "keys"), join(root, "keys-link"));
    expect(keyVerdict(join(root, "keys-link", "k"))).toMatch(/behind a symbolic link/);
    for (const dir of [paths.configDir, paths.dataDir]) {
      fs.copyFileSync(key, join(dir, "k"));
      expect(keyVerdict(join(dir, "k"))).toMatch(/own folder/);
    }
    expect(keyVerdict(join(root, "keys"))).toMatch(/not a regular file/);
    expect(keyVerdict(join(root, "absent"))).toMatch(/missing/);
    expect(keyVerdict("/etc/hostname")).not.toBeNull();
  });

  test.skipIf(uid === 0)("for files this user cannot read", () => {
    fs.chmodSync(key, 0o000);
    expect(keyVerdict()).toMatch(/EACCES/);
    fs.chmodSync(join(vaultDir, "sealed.json"), 0o000);
    expect(storeVerdict()).toMatch(/EACCES/);
  });

  test("for the store and its folder", () => {
    expect(storeVerdict()).toBeNull();
    fs.chmodSync(join(vaultDir, "sealed.json"), 0o644);
    expect(storeVerdict()).toMatch(/other users/);
    fs.chmodSync(join(vaultDir, "sealed.json"), 0o600);
    fs.chmodSync(vaultDir, 0o755);
    expect(storeVerdict()).toMatch(/folder other users/);
    fs.chmodSync(vaultDir, 0o700);
    fs.renameSync(vaultDir, join(root, "moved"));
    fs.symlinkSync(join(root, "moved"), vaultDir);
    expect(storeVerdict()).toMatch(/real folder/);
    fs.unlinkSync(vaultDir);
    expect(storeVerdict()).toMatch(/missing/);
  });

  test("another owner is refused, root only for the key", () => {
    expect(keyFileProblem(key, paths, uid + 1)).toMatch(/another user/);
    expect(storeProblem(paths.configDir, uid + 1)).toMatch(/another user/);
  });
});
