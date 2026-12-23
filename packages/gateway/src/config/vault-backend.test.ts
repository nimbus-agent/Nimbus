import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readVaultBackend } from "./vault-backend.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-vault-backend-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const KEY = join(tmpdir(), "nimbus.key");
function read(toml: string, name = "nimbus.toml"): ReturnType<typeof readVaultBackend> {
  writeFileSync(join(dir, name), toml);
  return readVaultBackend(dir);
}

describe("readVaultBackend", () => {
  test("no file, no folder and no [vault] table all mean the system store", () => {
    expect(readVaultBackend(dir)).toEqual({ kind: "system" });
    expect(readVaultBackend(join(dir, "absent"))).toEqual({ kind: "system" });
    expect(read('[llm]\nbackend = "sealed-file"\n')).toEqual({ kind: "system" });
    expect(read("# [vault]\n[vaults]\nx = 1\n")).toEqual({ kind: "system" });
  });

  test("reads both key sources, with comments and CRLF", () => {
    expect(
      read(`[vault] # here\r\nbackend = "sealed-file"\r\nkey_file = "${KEY}" # k\r\n`),
    ).toEqual({
      kind: "sealed-file",
      source: { kind: "key-file", path: KEY },
    });
    expect(read('[vault]\nbackend = "sealed-file"\nkey_source = "systemd-credential"\n')).toEqual({
      kind: "sealed-file",
      source: { kind: "systemd-credential" },
    });
  });

  test.each([
    ["an empty table", "[vault]\n"],
    ["another backend", '[vault]\nbackend = "keyring"\n'],
    ["no source", '[vault]\nbackend = "sealed-file"\n'],
    [
      "two sources",
      `[vault]\nbackend = "sealed-file"\nkey_file = "${KEY}"\nkey_source = "systemd-credential"\n`,
    ],
    ["another source", '[vault]\nbackend = "sealed-file"\nkey_source = "tpm"\n'],
    ["a relative path", '[vault]\nbackend = "sealed-file"\nkey_file = "nimbus.key"\n'],
    ["an unknown key", '[vault]\nbackend = "sealed-file"\nkeyfile = "x"\n'],
    ["a repeated key", '[vault]\nbackend = "sealed-file"\nbackend = "sealed-file"\n'],
    ["a bare value", "[vault]\nbackend = sealed-file\n"],
    ["an unterminated string", '[vault]\nbackend = "sealed-file\n'],
    ["a repeated table", "[vault]\n[llm]\n[vault]\n"],
    ["an unclosed header", '[vault\nbackend = "sealed-file"\n'],
    ["text after the header", '[llm]\n[vault] x\nbackend = "sealed-file"\n'],
    ["a nested table", "[vault.sealed]\n"],
    ["a dotted key", 'vault.backend = "sealed-file"\n'],
    ["an inline table", 'vault = { backend = "sealed-file" }\n'],
  ])("%s stops the start instead of meaning the system store", (_name, toml) => {
    expect(() => read(toml)).toThrow(/nimbus\.toml \[vault\]: /);
  });

  test("single quotes say the same as double quotes", () => {
    expect(read(`[vault]\nbackend = 'sealed-file'\nkey_file = '${KEY}'\n`)).toEqual({
      kind: "sealed-file",
      source: { kind: "key-file", path: KEY },
    });
  });

  test("a spaced or quoted header is the same table", () => {
    expect(() => read('[ "vault" ]\n')).toThrow(/backend can only be/);
  });

  test("a profile cannot choose the store", () => {
    expect(() => read('[vault]\nbackend = "sealed-file"\n', "nimbus.work.toml")).toThrow(
      /not in a profile/,
    );
  });

  test("a config that cannot be read is not taken for a missing one", () => {
    mkdirSync(join(dir, "nimbus.toml"));
    expect(() => readVaultBackend(dir)).toThrow(/cannot be read/);
  });
});
