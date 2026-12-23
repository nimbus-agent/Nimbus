import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { doctorSealedVaultStatus } from "../commands/doctor-core/vault-probe.ts";
import { formatDoctorVaultLine } from "../commands/doctor-core/vault-report.ts";
import { runVaultUse, type VaultUseDeps, vaultUseRoleArgs } from "../commands/vault-use.ts";
import {
  readSealedVaultConfig,
  systemdStartRefusal,
  updateRestartRefusal,
} from "./sealed-vault.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-cli-sealed-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (line: string): void =>
  writeFileSync(join(dir, "nimbus.toml"), `[vault]\nbackend = "sealed-file"\n${line}\n`);
const SYSTEMD = 'key_source = "systemd-credential"';

describe("the CLI's view of a sealed vault", () => {
  test("names the key source, and null for the system store", () => {
    expect(readSealedVaultConfig(dir)).toBeNull();
    write('key_file = "/k"');
    expect(readSealedVaultConfig(dir)).toEqual({ kind: "key-file", path: "/k" });
    write(SYSTEMD);
    expect(readSealedVaultConfig(dir)).toEqual({ kind: "systemd-credential" });
    write("");
    expect(readSealedVaultConfig(dir)).toEqual({ kind: "invalid" });
    write('key_file = "/k"\nkey_source = "systemd-credential"');
    expect(readSealedVaultConfig(dir)).toEqual({ kind: "invalid" });
  });

  test("a [vault] table the gateway would refuse is invalid, never the system store", () => {
    const toml = join(dir, "nimbus.toml");
    writeFileSync(toml, "[vault] # mine\nbackend = 'sealed-file' # why\nkey_file = '/k' # there\n");
    expect(readSealedVaultConfig(dir)).toEqual({ kind: "key-file", path: "/k" });
    const good = '[vault]\nbackend = "sealed-file"\n';
    for (const bad of [
      '[vault]\nbackend = "sealed-flie"\n',
      "vault = 1\n",
      "[vault\n",
      `${good}key_file = "relative"\n`,
      `${good}key_file = "/k"\nkeyfile = "x"\n`,
      `[llm\nx = 1\n${good}key_source = "systemd-credential"\n`,
    ]) {
      writeFileSync(toml, bad);
      expect(readSealedVaultConfig(dir)).toEqual({ kind: "invalid" });
      expect(updateRestartRefusal(dir, {})).toMatch(/might not start again/);
    }
    writeFileSync(toml, "[llm\n[vaults]\n");
    expect(readSealedVaultConfig(dir)).toBeNull();
    expect(updateRestartRefusal(dir, {})).toBeNull();
  });

  test("only a systemd key outside systemd refuses a start", () => {
    write('key_file = "/k"');
    expect(systemdStartRefusal(dir, {})).toBeNull();
    write(SYSTEMD);
    expect(systemdStartRefusal(dir, {})).toMatch(/systemctl/);
    expect(updateRestartRefusal(dir, {})).toMatch(/systemctl.*Stop the service/);
    expect(systemdStartRefusal(dir, { CREDENTIALS_DIRECTORY: "/run/c" })).toBeNull();
  });

  test("doctor names what is missing, and never the key's path", () => {
    const paths = { configDir: dir, dataDir: join(dir, "data") };
    expect(doctorSealedVaultStatus(paths, "linux")).toBeNull();
    write('key_file = "/secret-place/k"');
    expect(doctorSealedVaultStatus(paths, "linux")).toMatchObject({
      detail: "the sealed vault is missing",
    });
    expect(doctorSealedVaultStatus(paths, "darwin")).toMatchObject({
      exit: 2,
      detail: "a sealed vault is for Linux only",
    });
  });

  // Windows files have no POSIX modes to pass the checks.
  test.skipIf(process.platform === "win32")("doctor passes a store and key in order", () => {
    const paths = { configDir: dir, dataDir: join(dir, "data") };
    const line = (): string => {
      const s = doctorSealedVaultStatus(paths, "linux");
      return s === null ? "" : formatDoctorVaultLine(s);
    };
    mkdirSync(join(dir, "vault"), { mode: 0o700 });
    writeFileSync(join(dir, "vault", "sealed.json"), "{}", { mode: 0o600 });
    // Under the home folder: a key in a folder others can write to is refused.
    const home = realpathSync(mkdtempSync(join(homedir(), ".nimbus-secret-place-")));
    const key = join(home, "k");
    try {
      write(`key_file = "${key}"`);
      expect(line()).toMatch(/key file is missing/);
      expect(line()).not.toContain("secret-place");
      writeFileSync(key, "x", { mode: 0o600 });
      expect(line()).toMatch(/^\[ok\] Vault: sealed file.*a key file/);
      chmodSync(key, 0o644);
      expect(line()).toMatch(/other users/);
      write(SYSTEMD);
      expect(line()).toMatch(/^\[ok\] Vault: sealed file.*systemd/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a config that cannot be read is not taken for one with no table", () => {
    mkdirSync(join(dir, "nimbus.toml"));
    expect(readSealedVaultConfig(dir)).toEqual({ kind: "invalid" });
    expect(updateRestartRefusal(dir, {})).toMatch(/cannot be read/);
  });

  test("doctor refuses a table that names no key source", () => {
    write("");
    expect(doctorSealedVaultStatus({ configDir: dir, dataDir: dir })).toMatchObject({
      state: "sealed-file-problem",
      exit: 2,
    });
  });

  test("vault use runs the gateway's setup role and ends with its exit code", () => {
    const before = process.exitCode;
    const seen: unknown[] = [];
    const use = (launch: ReturnType<VaultUseDeps["resolveLaunch"]>): void =>
      runVaultUse(["sealed-file", "--key-file", "k"], {
        resolveLaunch: () => launch,
        run: (cmd, cwd) => {
          seen.push(cmd, cwd);
          return 3;
        },
      });
    try {
      use({ ok: true, cmd: ["gw"], cwd: "/w" });
      expect(seen).toEqual([
        ["gw", "__nimbus-vault-setup", "--key-file", join(process.cwd(), "k")],
        "/w",
      ]);
      expect(process.exitCode).toBe(3);
      expect(() => use({ ok: false, message: "no gateway" })).toThrow("no gateway");
    } finally {
      process.exitCode = before ?? 0;
    }
  });

  test("vault use passes only its own options on, with an absolute key path", () => {
    const got = vaultUseRoleArgs(["sealed-file", "--key-file", "k", "--start-empty"]);
    expect(got).toEqual(["--key-file", join(process.cwd(), "k"), "--start-empty"]);
    for (const bad of [
      [],
      ["keyring"],
      ["sealed-file"],
      ["sealed-file", "--key-file"],
      ["sealed-file", "--key-file", "k", "x"],
    ]) {
      expect(() => vaultUseRoleArgs(bad)).toThrow(/Usage: nimbus vault use/);
    }
  });
});
