import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionRow } from "../automation/extension-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { MockVault } from "../vault/mock.ts";
import type { ExtensionManifest } from "./manifest.ts";
import { assertPublisherSignature } from "./verified-extension-trust.ts";

const ID = "com.example.signed";
const manifest = { id: ID, publisher: { id: "acme", key: "k" } } as unknown as ExtensionManifest;

let db: Database;
let dir: string;

beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  dir = mkdtempSync(join(tmpdir(), "nimbus-spawn-trust-"));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A row whose stored manifest hash matches `text`, unless `hash` says otherwise. */
function row(text: string | undefined, hash?: string): ExtensionRow {
  if (text !== undefined) writeFileSync(join(dir, "nimbus.extension.json"), text);
  return {
    id: ID,
    install_path: dir,
    manifest_hash:
      hash ??
      createHash("sha256")
        .update(text ?? "")
        .digest("hex"),
  } as unknown as ExtensionRow;
}

const check = (r: ExtensionRow, vault = new MockVault()) =>
  assertPublisherSignature(db, r, manifest, undefined, vault);

describe("assertPublisherSignature refuses what it cannot verify", () => {
  test.each([
    ["a manifest that is gone", undefined, undefined, "manifest could not be read"],
    ["bytes that no longer match the row", "{}", "0".repeat(64), "changed during verification"],
    ["bytes that are not JSON", "{nope", undefined, "is not valid JSON"],
    ["a manifest that is an array", "[]", undefined, "is not an object"],
    ["a manifest with no signature", "{}", undefined, "carries no signature"],
  ])("%s", async (_name, text, hash, message) => {
    await expect(check(row(text, hash))).rejects.toMatchObject({
      code: "ERR_EXTENSION_RUN_UNVERIFIED",
      message: expect.stringContaining(message),
    });
  });

  test("a publisher key the Vault does not hold", async () => {
    await expect(check(row('{"signature":"c2ln"}'))).rejects.toThrow("is not in the Vault");
  });

  test("a Vault that cannot be read", async () => {
    const vault = new MockVault();
    vault.get = () => Promise.reject(new Error("keychain locked"));
    await expect(check(row('{"signature":"c2ln"}'), vault)).rejects.toThrow(
      "could not be read from the Vault: keychain locked",
    );
  });

  test("a manifest that names no publisher is not checked at all", async () => {
    const vault = new MockVault();
    const keyRead = spyOn(vault, "get");
    const unsigned = { id: ID } as ExtensionManifest;
    await expect(
      assertPublisherSignature(db, row(undefined), unsigned, undefined, vault),
    ).resolves.toBeUndefined();
    expect(keyRead).not.toHaveBeenCalled();
  });
});
