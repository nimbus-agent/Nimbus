import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { readVaultBackend } from "../../config/vault-backend.ts";
import type { LinuxVaultState } from "../../platform/index.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import { decodeMachineKey } from "./machine-key.ts";
import { SealedFileVault } from "./sealed-file-vault.ts";
import { acquireStoreLock } from "./store-lock.ts";
import { parseVaultSetupArgs, setUpSealedVault, type VaultSetupDeps } from "./vault-setup.ts";

// Under the home folder, not the temp one: the rules refuse a key whose own folder others can write,
// and a path with a backslash cannot be written to nimbus.toml, so the runs below are POSIX-only.
const POSIX = process.platform !== "win32";
let root: string;
let configDir: string;
let keyFile: string;
let lines: string[];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(homedir(), ".nimbus-vault-setup-")));
  configDir = join(root, "config");
  mkdirSync(join(configDir, "vault"), { recursive: true, mode: 0o700 });
  keyFile = join(root, "nimbus.key");
  writeFileSync(keyFile, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 });
  lines = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function deps(over: Partial<VaultSetupDeps> = {}): VaultSetupDeps {
  return {
    paths: { configDir, dataDir: join(root, "data") } as PlatformPaths,
    platform: "linux",
    gatewayAnswers: async () => false,
    keyringState: async (): Promise<LinuxVaultState> => "no-session-bus",
    keyringKeys: async () => [],
    secret: async () => new TextEncoder().encode("correct horse battery"),
    out: (l) => lines.push(l),
    ...over,
  };
}
const args = { systemdCredential: false, startEmpty: false };
const toml = (): string => join(configDir, "nimbus.toml");

async function stored(key: string): Promise<string | null> {
  const lock = acquireStoreLock(join(configDir, "vault"));
  try {
    const machine = decodeMachineKey(readFileSync(keyFile), "key file");
    return await SealedFileVault.open(join(configDir, "vault"), machine, lock).get(key);
  } finally {
    lock.release();
  }
}

describe("parseVaultSetupArgs", () => {
  test("takes the three options and nothing else", () => {
    const abs = join(root, "k").replaceAll("\\", "/");
    expect(
      parseVaultSetupArgs(["--key-file", abs, "--systemd-credential", "--start-empty"]),
    ).toEqual({
      keyFile: abs,
      systemdCredential: true,
      startEmpty: true,
    });
    expect(() => parseVaultSetupArgs(["--key-file", "rel"])).toThrow(/absolute/);
    expect(() => parseVaultSetupArgs([])).toThrow(/absolute/);
    expect(() => parseVaultSetupArgs(["--force"])).toThrow(/Unknown option/);
    expect(() => parseVaultSetupArgs(["--key-file", `${abs}"x`])).toThrow(/quote/);
  });
});

test("a passphrase goes with no key file, and arrives nowhere in the arguments", () => {
  expect(parseVaultSetupArgs(["--passphrase"]).keyFile).toBeUndefined();
  expect(() => parseVaultSetupArgs(["--passphrase", "--key-file", "/k"])).toThrow(/neither/);
  expect(() => parseVaultSetupArgs(["--passphrase", "--systemd-credential"])).toThrow(/neither/);
  expect(() => parseVaultSetupArgs(["--passphrase", "horse"])).toThrow(/Unknown option/);
});

describe("setUpSealedVault refuses before it writes anything", () => {
  const nothingWritten = (): void => {
    expect(existsSync(join(configDir, "vault", "sealed.json"))).toBe(false);
    expect(existsSync(toml())).toBe(false);
  };

  test("on another system, in the demo, with a gateway up, with no key file", async () => {
    const run = (d: Partial<VaultSetupDeps>, file = keyFile): Promise<void> =>
      setUpSealedVault({ ...args, keyFile: file }, deps(d));
    await expect(run({ platform: "darwin" })).rejects.toThrow(/Linux only/);
    await expect(
      run({ paths: { configDir, dataDir: root, demo: true } as PlatformPaths }),
    ).rejects.toThrow(/demo/);
    await expect(run({ gatewayAnswers: async () => true })).rejects.toThrow(/nimbus stop/);
    await expect(run({}, join(root, "absent"))).rejects.toThrow(/head -c 32 \/dev\/urandom/);
    nothingWritten();
  });

  test.skipIf(!POSIX)("when a keyring holds credentials or cannot be looked into", async () => {
    const run = (state: LinuxVaultState, keys: string[] | null): Promise<void> =>
      setUpSealedVault(
        { ...args, keyFile },
        deps({ keyringState: async () => state, keyringKeys: async () => keys }),
      );
    await expect(run("ok", ["github.pat"])).rejects.toThrow(
      /holds 1 Nimbus credential.*data export/s,
    );
    await expect(run("ok", null)).rejects.toThrow(/cannot look into/);
    await expect(run("locked", [])).rejects.toThrow(/cannot look into/);
    await expect(run("unverified", [])).rejects.toThrow(/cannot look into/);
    nothingWritten();
  });
});

describe.skipIf(!POSIX)("setUpSealedVault", () => {
  test("makes the store, then names it, and keeps the rest of nimbus.toml", async () => {
    writeFileSync(toml(), "[llm]\nprefer_local = true\n");
    await setUpSealedVault({ ...args, keyFile }, deps());
    expect(readFileSync(toml(), "utf8")).toBe(
      `[llm]\nprefer_local = true\n\n[vault]\nbackend = "sealed-file"\nkey_file = "${keyFile}"\n`,
    );
    expect(readVaultBackend(configDir)).toEqual({
      kind: "sealed-file",
      source: { kind: "key-file", path: keyFile },
    });
    expect(lines.join("\n")).toMatch(/starts empty/);
    expect(lines.join("\n")).toMatch(/Nobody can recover/);
  });

  test("a second run reconnects a reset nimbus.toml and keeps what is stored", async () => {
    await setUpSealedVault({ ...args, keyFile }, deps());
    const lock = acquireStoreLock(join(configDir, "vault"));
    const machine = decodeMachineKey(readFileSync(keyFile), "key file");
    await SealedFileVault.open(join(configDir, "vault"), machine, lock).set("github.pat", "kept");
    lock.release();
    rmSync(toml());
    await setUpSealedVault({ ...args, keyFile }, deps());
    expect(await stored("github.pat")).toBe("kept");
    expect(lines.join("\n")).toMatch(/already here/);
  });

  test("another key does not replace a store, and nimbus.toml is not written", async () => {
    await setUpSealedVault({ ...args, keyFile }, deps());
    rmSync(toml());
    const other = join(root, "other.key");
    writeFileSync(other, randomBytes(32).toString("base64"), { mode: 0o600 });
    await expect(setUpSealedVault({ ...args, keyFile: other }, deps())).rejects.toThrow(
      /did not open/,
    );
    expect(existsSync(toml())).toBe(false);
    expect(await stored("github.pat")).toBeNull();
  });

  test("--systemd-credential names systemd, and a different source later is refused", async () => {
    await setUpSealedVault({ keyFile, systemdCredential: true, startEmpty: false }, deps());
    expect(readVaultBackend(configDir)).toEqual({
      kind: "sealed-file",
      source: { kind: "systemd-credential" },
    });
    await expect(setUpSealedVault({ ...args, keyFile }, deps())).rejects.toThrow(
      /another key source/,
    );
  });

  test("a table another run wrote meanwhile is not written twice", async () => {
    const table = `[vault]\nbackend = "sealed-file"\nkey_file = "${keyFile}"\n`;
    const keyringState = async (): Promise<LinuxVaultState> => {
      writeFileSync(toml(), table);
      return "no-session-bus";
    };
    await setUpSealedVault({ ...args, keyFile }, deps({ keyringState }));
    expect(readFileSync(toml(), "utf8")).toBe(table);
  });

  test("--start-empty goes on past a keyring with credentials", async () => {
    await setUpSealedVault(
      { keyFile, systemdCredential: false, startEmpty: true },
      deps({ keyringState: async () => "ok", keyringKeys: async () => ["github.pat"] }),
    );
    expect(await stored("github.pat")).toBeNull();
  });
});
