import { describe, expect, test } from "bun:test";

import { checkSealedVaultConfinement } from "./sealed-vault.ts";

const SRC = "packages/gateway/src/";
const rules = (relPath: string, contents: string): string[] =>
  checkSealedVaultConfinement([{ relPath, contents }]).map((v) => v.rule);

describe("D57 sealed vault confinement", () => {
  test.each([
    ['import { openSealedVault } from "../vault/x.ts";', "sealed-vault-one-opener"],
    ['Bun.spawn(["git", f(env2)], { stdout: "pipe" });\nconst env = 1;', "spawn-env-named"],
    ["Bun.spawnSync({ cmd });", "spawn-env-named"],
    ['Bun.spawn(["env"]);', "spawn-env-named"],
    ["Bun.spawn(cmd, { ...(env ? { env } : {}) });", "spawn-env-named"],
    ["Bun.spawn(cmd, { stdio: f(env) });", "spawn-env-named"],
    ["readMachineKey(source, paths);", "sealed-vault-key-confined"],
    ["SealedFileVault.open(dir, key, lock);", "sealed-vault-key-confined"],
    ['process.env["CREDENTIALS_DIRECTORY"]', "systemd-credential-confined"],
    ['spawn(exe, ["__nimbus-vault-setup"]);', "vault-setup-role-confined"],
  ])("%s outside its place is a violation", (code, rule) => {
    expect(rules(`${SRC}ipc/x.ts`, code)).toEqual([rule]);
  });

  test("the allowed places, comments, tests and other packages pass", () => {
    expect(rules(`${SRC}vault/factory.ts`, "openSealedVault(paths, s)")).toEqual([]);
    expect(rules(`${SRC}vault/sealed-file/vault-setup.ts`, "readMachineKey(s, p)")).toEqual([]);
    expect(rules(`${SRC}ipc/x.ts`, "// readMachineKey is elsewhere")).toEqual([]);
    expect(rules(`${SRC}ipc/x.ts`, "Bun.spawn(cmd, { env: process.env })")).toEqual([]);
    expect(rules(`${SRC}ipc/x.ts`, "Bun.spawnSync({ cmd, env })")).toEqual([]);
    expect(rules(`${SRC}ipc/x.ts`, 'Bun.spawn(["echo", ")", "\\""], { env: e })')).toEqual([]);
    expect(rules(`${SRC}ipc/x.test.ts`, "readMachineKey(s, p)")).toEqual([]);
    expect(rules("packages/cli/src/x.ts", '"CREDENTIALS_DIRECTORY"')).toEqual([]);
  });

  test("the setup folder may not call the gateway's own opener", () => {
    expect(rules(`${SRC}vault/sealed-file/vault-setup.ts`, "openSealedVault(p, s)")).toEqual([
      "sealed-vault-one-opener",
    ]);
  });
});
