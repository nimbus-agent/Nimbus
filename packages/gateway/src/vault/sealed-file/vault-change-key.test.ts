import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { readVaultBackend } from "../../config/vault-backend.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import { MAX_PASSPHRASE_BYTES } from "./passphrase-source.ts";
import { SEALED_FILE, SealedFileVault } from "./sealed-file-vault.ts";
import type { VaultKey } from "./sealed-format.ts";
import { acquireStoreLock } from "./store-lock.ts";
import { changeVaultKey, checkVaultPassphrase, parseChangeKeyArgs } from "./vault-change-key.ts";
import type { VaultSetupDeps } from "./vault-setup.ts";

/** Each passphrase derivation costs about a second, and more on a CI runner. */
const SLOW_MS = 120_000;
let root: string;
let configDir: string;
let vaultDir: string;
let lines: string[];

beforeEach(() => {
  // Under the home folder: the rules refuse a key whose own folder others can write.
  root = fs.realpathSync(fs.mkdtempSync(join(homedir(), ".nimbus-change-key-")));
  configDir = join(root, "config");
  vaultDir = join(configDir, "vault");
  fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
  lines = [];
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const pass = (s: string): VaultKey => ({ passphrase: bytes(s) });
function deps(secret = "", over: Partial<VaultSetupDeps> = {}): VaultSetupDeps {
  return {
    paths: { configDir, dataDir: join(root, "data") } as PlatformPaths,
    platform: "linux",
    gatewayAnswers: async () => false,
    keyringState: async () => "no-session-bus",
    keyringKeys: async () => [],
    secret: async () => bytes(secret),
    out: (l) => lines.push(l),
    ...over,
  };
}
function configure(source: string): void {
  fs.writeFileSync(join(configDir, "nimbus.toml"), `[vault]\nbackend = "sealed-file"\n${source}\n`);
}
async function makeStore(key: VaultKey): Promise<void> {
  const lock = acquireStoreLock(vaultDir);
  SealedFileVault.create(vaultDir, key, lock);
  const copy: VaultKey = "passphrase" in key ? { passphrase: key.passphrase.slice() } : key.slice();
  await SealedFileVault.open(vaultDir, copy, lock).set("github.pat", "kept");
  lock.release();
}
const storeText = (): string => fs.readFileSync(join(vaultDir, SEALED_FILE), "utf8");

test("parseChangeKeyArgs takes two absolute paths and nothing else", () => {
  expect(parseChangeKeyArgs([])).toEqual({});
  expect(parseChangeKeyArgs(["--new-key-file", "/n", "--key-file", "/o"])).toEqual({
    newKeyFile: "/n",
    keyFile: "/o",
  });
  expect(() => parseChangeKeyArgs(["--new-key-file"])).toThrow(/absolute/);
  expect(() => parseChangeKeyArgs(["--new-key-file", "n"])).toThrow(/absolute/);
  expect(() => parseChangeKeyArgs(["--passphrase", "x"])).toThrow(/Unknown option/);
});

describe("change-key refuses", () => {
  test("elsewhere, with a gateway up, with no sealed vault, and the wrong options", async () => {
    await expect(changeVaultKey({}, deps("", { platform: "darwin" }))).rejects.toThrow(/Linux/);
    await expect(
      changeVaultKey({}, deps("", { gatewayAnswers: async () => true })),
    ).rejects.toThrow(/nimbus stop/);
    await expect(changeVaultKey({}, deps())).rejects.toThrow(/names no sealed vault/);
    configure('key_source = "passphrase"');
    await expect(changeVaultKey({ newKeyFile: "/n" }, deps())).rejects.toThrow(/no key file/);
    configure('key_source = "systemd-credential"');
    await expect(changeVaultKey({}, deps())).rejects.toThrow(/--new-key-file is needed/);
    await expect(changeVaultKey({ newKeyFile: "/n" }, deps())).rejects.toThrow(/old one with/);
  });
});

describe("change-key on a passphrase store", () => {
  test(
    "the new one opens it with everything in it, and the old one with an old copy does not",
    async () => {
      await makeStore(pass("correct horse battery"));
      configure('key_source = "passphrase"');
      const oldCopy = storeText();
      await changeVaultKey({}, deps("correct horse battery\0 a new pass phrase "));
      expect(SealedFileVault.opens(vaultDir, pass("correct horse battery"))).toBe(false);
      const lock = acquireStoreLock(vaultDir);
      const v = SealedFileVault.open(vaultDir, pass(" a new pass phrase "), lock);
      expect(await v.get("github.pat")).toBe("kept");
      lock.release();
      const field = (t: string): string => (JSON.parse(t) as { wrap: { ct: string } }).wrap.ct;
      expect(field(storeText())).not.toBe(field(oldCopy));
      expect(lines.join()).toMatch(/still opens copies/);
    },
    SLOW_MS,
  );

  test(
    "a wrong old one changes nothing, and is not called right when the new one is already current",
    async () => {
      await makeStore(pass("correct horse battery"));
      configure('key_source = "passphrase"');
      const before = storeText();
      await expect(
        changeVaultKey({}, deps("not the passphrase\0another long phrase")),
      ).rejects.toThrow(/Nothing was changed/);
      await changeVaultKey({}, deps("not the passphrase\0correct horse battery"));
      expect(lines).toEqual([expect.stringContaining("already opened with the new one")]);
      expect(storeText()).toBe(before);
      expect(fs.existsSync(join(vaultDir, `${SEALED_FILE}.tmp`))).toBe(false);
    },
    SLOW_MS,
  );

  test("the same, a short, or an incomplete pair is refused before the store is read", async () => {
    configure('key_source = "passphrase"');
    const run = (s: string): Promise<void> => changeVaultKey({}, deps(s));
    await expect(run("correct horse battery\0correct horse battery")).rejects.toThrow(/same/);
    await expect(run("correct horse battery\0short")).rejects.toThrow(/at least 12/);
    for (const bad of ["only one", "\0new one of twelve", "old\0", "a\0b\0c"]) {
      await expect(run(bad)).rejects.toThrow(/not both sent/);
    }
    await expect(run(`old\0${"x".repeat(MAX_PASSPHRASE_BYTES + 1)}`)).rejects.toThrow(/both/);
  });

  test(
    "check answers while a gateway holds the store, and never writes",
    async () => {
      await makeStore(pass("correct horse battery"));
      const before = storeText();
      const lock = acquireStoreLock(vaultDir);
      try {
        expect(await checkVaultPassphrase(deps("correct horse battery"))).toBe(true);
        expect(await checkVaultPassphrase(deps("wrong horse battery"))).toBe(false);
      } finally {
        lock.release();
      }
      expect(storeText()).toBe(before);
    },
    SLOW_MS,
  );
});

describe.skipIf(process.platform === "win32")("change-key on a store with a key file", () => {
  let oldFile: string;
  let newFile: string;
  const keyOf = (f: string): Uint8Array =>
    new Uint8Array(Buffer.from(fs.readFileSync(f, "utf8"), "base64"));
  beforeEach(async () => {
    oldFile = join(root, "old.key");
    newFile = join(root, "new.key");
    for (const f of [oldFile, newFile]) {
      fs.writeFileSync(f, randomBytes(32).toString("base64"), { mode: 0o600 });
    }
    await makeStore(keyOf(oldFile));
    configure(`key_file = "${oldFile}"`);
  });
  const named = (): unknown => readVaultBackend(configDir);
  const change = (): Promise<void> => changeVaultKey({ newKeyFile: newFile }, deps());

  test("moves the store and the config to the new key, and leaves both files", async () => {
    await change();
    expect(SealedFileVault.opens(vaultDir, keyOf(newFile))).toBe(true);
    expect(SealedFileVault.opens(vaultDir, keyOf(oldFile))).toBe(false);
    expect(named()).toEqual({ kind: "sealed-file", source: { kind: "key-file", path: newFile } });
  });

  test("a crash before the config is written is finished by the same command, old file or not", async () => {
    for (const removeOld of [false, true]) {
      configure(`key_file = "${oldFile}"`);
      const rename = fs.renameSync;
      const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        // Only the new text: the writer puts the original back, which must still work.
        if (String(from).endsWith("content")) throw new Error("power cut");
        rename(from, to);
      });
      try {
        await expect(change()).rejects.toThrow();
      } finally {
        spy.mockRestore();
      }
      expect(SealedFileVault.opens(vaultDir, keyOf(newFile))).toBe(true);
      if (removeOld) fs.rmSync(oldFile);
      await change();
      expect(named()).toMatchObject({ source: { path: newFile } });
    }
  });

  test("the config never names the new key before the store is durable", async () => {
    const sync = fs.fsyncSync;
    const spy = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      if (fs.fstatSync(fd).isDirectory()) throw new Error("EIO");
      sync(fd);
    });
    try {
      await expect(change()).rejects.toThrow("EIO");
      // The store opens with the new key now, but a power cut could still bring the old one back.
      await expect(change()).rejects.toThrow("EIO");
      expect(named()).toMatchObject({ source: { path: oldFile } });
    } finally {
      spy.mockRestore();
    }
    await change();
    expect(named()).toMatchObject({ source: { path: newFile } });
  });

  test("a refused new key file, the same key, and a stranger's store change nothing", async () => {
    const before = storeText();
    fs.chmodSync(newFile, 0o644);
    await expect(change()).rejects.toThrow(/chmod 600/);
    fs.chmodSync(newFile, 0o600);
    fs.copyFileSync(oldFile, newFile);
    await expect(change()).rejects.toThrow(/same as the old/);
    for (const f of [oldFile, newFile]) {
      fs.writeFileSync(f, randomBytes(32).toString("base64"), { mode: 0o600 });
    }
    await expect(change()).rejects.toThrow(/Nothing was changed/);
    expect(storeText()).toBe(before);
    expect(named()).toMatchObject({ source: { path: oldFile } });
  });

  test("a folder others can write to is refused before a lock file lands in it", async () => {
    fs.rmSync(vaultDir, { recursive: true });
    fs.mkdirSync(vaultDir);
    fs.chmodSync(vaultDir, 0o777);
    await expect(change()).rejects.toThrow(/vault folder/);
    expect(fs.readdirSync(vaultDir)).toEqual([]);
  });

  test("a config that names the other kind of key is told so, not that the key is wrong", async () => {
    configure('key_source = "passphrase"');
    const say = /made with a key, and nimbus.toml names a passphrase/;
    await expect(changeVaultKey({}, deps("some old phrase\0some new phrase"))).rejects.toThrow(say);
    await expect(checkVaultPassphrase(deps("some old phrase"))).rejects.toThrow(say);
  });

  test("for systemd both files are given, a wrong old one fails, and the config stays", async () => {
    configure('key_source = "systemd-credential"');
    const both = { keyFile: oldFile, newKeyFile: newFile };
    const third = join(root, "third.key");
    fs.writeFileSync(third, randomBytes(32).toString("base64"), { mode: 0o600 });
    await expect(changeVaultKey({ ...both, keyFile: third }, deps())).rejects.toThrow(
      /Nothing was changed/,
    );
    // Stopped after the store changed and before it was durable: the same command finishes it.
    const sync = fs.fsyncSync;
    const spy = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      if (fs.fstatSync(fd).isDirectory()) throw new Error("EIO");
      sync(fd);
    });
    try {
      for (let i = 0; i < 2; i += 1) {
        await expect(changeVaultKey(both, deps())).rejects.toThrow("EIO");
      }
    } finally {
      spy.mockRestore();
    }
    await changeVaultKey(both, deps());
    expect(lines.join()).toMatch(/already opened with the new one/);
    expect(SealedFileVault.opens(vaultDir, keyOf(newFile))).toBe(true);
    expect(named()).toMatchObject({ source: { kind: "systemd-credential" } });
    expect(lines.join()).toMatch(/before you start Nimbus/);
  });
});
