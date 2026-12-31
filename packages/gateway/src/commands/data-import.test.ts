import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memVault, newIndex } from "../../test/fixtures/data-test-helpers.ts";
import { packBundle, unpackBundle } from "../db/tar-bundle.ts";
import { SIGN_IN_CHANGED_REFUSAL, watchSignIn } from "../engine/pinned-state.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { _addTestKdfProfile } from "../util/argon2-kdf.ts";
import { runDataExport } from "./data-export.ts";
import { DataImportVersionError, parseVaultEntries, runDataImport } from "./data-import.ts";

let _restoreTestKdf: () => void;
beforeAll(() => {
  _restoreTestKdf = _addTestKdfProfile({ t: 1, m: 1024, p: 1 });
});
afterAll(() => {
  _restoreTestKdf();
});

describe("data import", () => {
  const kdfParams = { t: 1, m: 1024, p: 1 } as const;

  test("round-trips vault credentials when passphrase matches", async () => {
    const sourceVault = memVault();
    await sourceVault.set("github.pat", "value_xyz");
    const idx = newIndex();
    const outPath = join(mkdtempSync(join(tmpdir(), "nimbus-import-")), "b.tar.gz");
    await runDataExport({
      output: outPath,
      includeIndex: false,
      passphrase: "pw",
      vault: sourceVault,
      index: idx,
      platform: "linux",
      nimbusVersion: "0.1.0",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      kdfParams,
    });

    const targetVault = memVault();
    const changed = [watchSignIn("github"), watchSignIn("github_actions")];
    const result = await runDataImport({
      bundlePath: outPath,
      passphrase: "pw",
      vault: targetVault,
      index: newIndex(),
    });
    expect(result.credentialsRestored).toBe(1);
    // What was approved for the account before the import is not sent to the restored one.
    expect(changed.map((c) => c("approved"))).toEqual([
      SIGN_IN_CHANGED_REFUSAL,
      SIGN_IN_CHANGED_REFUSAL,
    ]);
    expect(await targetVault.get("github.pat")).toBe("value_xyz");
  });

  test("a missing file and a file that is no archive are named", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-import-bad-"));
    const importOf = (bundlePath: string) =>
      runDataImport({ bundlePath, passphrase: "pw", vault: memVault(), index: newIndex() });
    await expect(importOf(join(dir, "none.tar.gz"))).rejects.toThrow(/^There is no file at /);
    const text = join(dir, "notes.txt");
    writeFileSync(text, "not an archive\n".repeat(100));
    await expect(importOf(text)).rejects.toThrow(/is not a Nimbus backup/);
  });

  test("the recovery seed opens the archive however it was typed", async () => {
    const sourceVault = memVault();
    await sourceVault.set("github.pat", "value_xyz");
    const outPath = join(mkdtempSync(join(tmpdir(), "nimbus-import-seed-")), "b.tar.gz");
    const { recoverySeed } = await runDataExport({
      output: outPath,
      includeIndex: false,
      passphrase: "pw",
      vault: sourceVault,
      index: newIndex(),
      platform: "linux",
      nimbusVersion: "0.1.0",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      kdfParams,
    });

    const targetVault = memVault();
    await runDataImport({
      bundlePath: outPath,
      recoverySeed: `  ${recoverySeed.toUpperCase().replaceAll(" ", " \n ")}\n`,
      vault: targetVault,
      index: newIndex(),
    });
    expect(await targetVault.get("github.pat")).toBe("value_xyz");
  });

  test("a wrong passphrase is refused in words a person can act on, and restores nothing", async () => {
    const sourceVault = memVault();
    await sourceVault.set("github.pat", "value_xyz");
    const outPath = join(mkdtempSync(join(tmpdir(), "nimbus-import-wrongpw-")), "b.tar.gz");
    await runDataExport({
      output: outPath,
      includeIndex: false,
      passphrase: "pw",
      vault: sourceVault,
      index: newIndex(),
      platform: "linux",
      nimbusVersion: "0.1.0",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      kdfParams,
    });

    const targetVault = memVault();
    await expect(
      runDataImport({
        bundlePath: outPath,
        passphrase: "not-the-passphrase",
        vault: targetVault,
        index: newIndex(),
      }),
    ).rejects.toThrow(/^Wrong passphrase: it does not open this archive\./);
    expect(await targetVault.get("github.pat")).toBeNull();
  });

  test("rollback deletes vault entries written in step 4 when a later step fails", async () => {
    const sourceVault = memVault();
    await sourceVault.set("github.pat", "value_xyz");
    const idx = newIndex();
    const outPath = join(mkdtempSync(join(tmpdir(), "nimbus-import-rollback-")), "b.tar.gz");
    await runDataExport({
      output: outPath,
      includeIndex: false,
      passphrase: "pw",
      vault: sourceVault,
      index: idx,
      platform: "linux",
      nimbusVersion: "0.1.0",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      kdfParams,
    });

    const targetVault = memVault();
    await expect(
      runDataImport({
        bundlePath: outPath,
        passphrase: "pw",
        vault: targetVault,
        index: newIndex(),
        injectFailureAfterVault: true,
      }),
    ).rejects.toThrow("injected failure");

    expect(await targetVault.get("github.pat")).toBeNull();
  });

  test("rejects bundle with tampered manifest hash", async () => {
    const sourceVault = memVault();
    await sourceVault.set("github.pat", "value_xyz");
    const idx = newIndex();
    const outDir = mkdtempSync(join(tmpdir(), "nimbus-import-tamper-"));
    const outPath = join(outDir, "b.tar.gz");
    await runDataExport({
      output: outPath,
      includeIndex: false,
      passphrase: "pw",
      vault: sourceVault,
      index: idx,
      platform: "linux",
      nimbusVersion: "0.1.0",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      kdfParams,
    });

    const { unpackBundle, packBundle } = await import("../db/tar-bundle.ts");
    const { writeFileSync } = await import("node:fs");
    const stage = mkdtempSync(join(tmpdir(), "nimbus-import-tamper-stage-"));
    await unpackBundle(outPath, stage);
    writeFileSync(join(stage, "watchers.json"), '[{"tampered":true}]');
    const tamperedPath = join(outDir, "tampered.tar.gz");
    await packBundle(stage, tamperedPath);

    await expect(
      runDataImport({
        bundlePath: tamperedPath,
        passphrase: "pw",
        vault: memVault(),
        index: newIndex(),
      }),
    ).rejects.toThrow(/integrity check failed/);
  });
});

/** A schema this build has not reached. Derived, never a literal: a literal 99 became current at V99. */
const NEWER_SCHEMA_VERSION = CURRENT_SCHEMA_VERSION + 1;

async function stageBundle(schemaVersion: number): Promise<string> {
  const sourceVault = memVault();
  await sourceVault.set("github.pat", "secret_value");
  const outPath = join(mkdtempSync(join(tmpdir(), `nimbus-sv${schemaVersion}-`)), "b.tar.gz");
  await runDataExport({
    output: outPath,
    includeIndex: false,
    passphrase: "pw",
    vault: sourceVault,
    index: newIndex(),
    platform: "linux",
    nimbusVersion: "0.1.0",
    schemaVersion,
    kdfParams: { t: 1, m: 1024, p: 1 } as const,
  });
  return outPath;
}

describe("runDataImport — schemaVersion compatibility check", () => {
  test("rejects a bundle with schema_version > current as archive_newer", async () => {
    const bundle = await stageBundle(NEWER_SCHEMA_VERSION);
    const err = await runDataImport({
      bundlePath: bundle,
      passphrase: "pw",
      vault: memVault(),
      index: newIndex(),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(DataImportVersionError);
    expect((err as DataImportVersionError).archiveSchemaVersion).toBe(NEWER_SCHEMA_VERSION);
    expect((err as DataImportVersionError).relation).toBe("archive_newer");
  });

  test("rejects a bundle with schema_version < current as archive_older_unsupported", async () => {
    const bundle = await stageBundle(10);
    const err = await runDataImport({
      bundlePath: bundle,
      passphrase: "pw",
      vault: memVault(),
      index: newIndex(),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(DataImportVersionError);
    expect((err as DataImportVersionError).archiveSchemaVersion).toBe(10);
    expect((err as DataImportVersionError).relation).toBe("archive_older_unsupported");
  });

  test("rejects a legacy v1 manifest as archive_older_unsupported (archiveSchemaVersion=0)", async () => {
    const bundle = await stageBundle(CURRENT_SCHEMA_VERSION);
    const stage = mkdtempSync(join(tmpdir(), "nimbus-legacy-stage-"));
    await unpackBundle(bundle, stage);
    const manifestPath = join(stage, "manifest.json");
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    const legacy = { ...parsed, version: 1 };
    delete (legacy as Record<string, unknown>)["schema_version"];
    writeFileSync(manifestPath, JSON.stringify(legacy, null, 2));
    const legacyBundle = join(stage, "legacy.tar.gz");
    await packBundle(stage, legacyBundle);

    const err = await runDataImport({
      bundlePath: legacyBundle,
      passphrase: "pw",
      vault: memVault(),
      index: newIndex(),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(DataImportVersionError);
    expect((err as DataImportVersionError).archiveSchemaVersion).toBe(0);
    expect((err as DataImportVersionError).relation).toBe("archive_older_unsupported");
  });

  test("no vault writes occur when schema_version is incompatible", async () => {
    const bundle = await stageBundle(NEWER_SCHEMA_VERSION);
    const targetVault = memVault();
    await runDataImport({
      bundlePath: bundle,
      passphrase: "pw",
      vault: targetVault,
      index: newIndex(),
    }).catch(() => {});
    expect(await targetVault.get("github.pat")).toBeNull();
  });

  test("happy path — matching schema_version restores credentials", async () => {
    const bundle = await stageBundle(CURRENT_SCHEMA_VERSION);
    const targetVault = memVault();
    const result = await runDataImport({
      bundlePath: bundle,
      passphrase: "pw",
      vault: targetVault,
      index: newIndex(),
    });
    expect(result.credentialsRestored).toBe(1);
    expect(await targetVault.get("github.pat")).toBe("secret_value");
  });
});

describe("parseVaultEntries", () => {
  test("accepts well-formed entries", () => {
    expect(parseVaultEntries('[{"key":"github.pat","value":"v"}]')).toEqual([
      { key: "github.pat", value: "v" },
    ]);
  });

  test.each([
    ["not JSON", "{", /not valid JSON/],
    ["not a list", '{"key":"github.pat"}', /not a list/],
    ["a non-object entry", "[1]", /entry 0 is not an object/],
    ["a non-string value", '[{"key":"github.pat","value":42}]', /entry 0 needs a string/],
    ["a malformed key", '[{"key":"../evil","value":"v"}]', /entry 0 has a malformed vault key/],
    [
      "a repeated key",
      '[{"key":"github.pat","value":"a"},{"key":"github.pat","value":"b"}]',
      /entry 1 repeats/,
    ],
  ])("refuses %s before anything is written", (_label, text, error) => {
    expect(() => parseVaultEntries(text)).toThrow(error);
  });

  test("an error never echoes the secret value", () => {
    expect(() => parseVaultEntries('[{"key":"Bad Key","value":"s3cret-value"}]')).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("s3cret-value") }),
    );
  });
});
