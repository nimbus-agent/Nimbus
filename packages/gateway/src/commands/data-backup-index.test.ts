import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memVault, newIndex } from "../../test/fixtures/data-test-helpers.ts";
import { _addTestKdfProfile } from "../db/data-vault-crypto.ts";
import { unpackBundle } from "../db/tar-bundle.ts";
import { CURRENT_SCHEMA_VERSION, type LocalIndex } from "../index/local-index.ts";
import { applyPendingIndexRestore } from "../platform/assemble/index-restore.ts";
import { runDataExport } from "./data-export.ts";
import { runDataImport } from "./data-import.ts";
import { PENDING_RESTORE_NAME } from "./data-import-index.ts";

// The v12.7.3 Windows smoke pass: a "full" backup was 12 KB. Export only set the manifest's
// `index_included`, and import restored credentials alone. These tests hold the index to the round trip.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function scratch(tag: string): string {
  const d = mkdtempSync(join(tmpdir(), `nimbus-backup-index-${tag}-`));
  dirs.push(d);
  return d;
}

const KDF = { t: 1, m: 1024, p: 1 };
let removeKdf: () => void = () => undefined;
beforeAll(() => {
  removeKdf = _addTestKdfProfile(KDF);
});
afterAll(() => removeKdf());

function seedItems(idx: LocalIndex, n: number): void {
  for (let i = 0; i < n; i++) {
    idx.rawDb.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, pinned)
       VALUES (?, 'github', 'test', ?, ?, 1, 1, 0)`,
      [`github-${String(i)}`, `ext-${String(i)}`, `secret title ${String(i)}`],
    );
  }
}

async function exportWithIndex(
  itemCount: number,
): Promise<{ bundle: string; exportDataDir: string }> {
  const vault = memVault();
  await vault.set("github.pat", "tok-from-backup");
  const idx = newIndex();
  seedItems(idx, itemCount);
  const exportDataDir = scratch("export-data");
  const bundle = join(scratch("out"), "backup.tar.gz");
  await runDataExport({
    output: bundle,
    includeIndex: true,
    passphrase: "correct horse battery staple",
    vault,
    index: idx,
    platform: "linux",
    nimbusVersion: "0.0.0-test",
    schemaVersion: CURRENT_SCHEMA_VERSION,
    kdfParams: KDF,
    dataDir: exportDataDir,
  });
  return { bundle, exportDataDir };
}

const itemsIn = (path: string): number => {
  const db = new Database(path, { readonly: true });
  try {
    return (db.query("SELECT COUNT(*) AS c FROM item").get() as { c: number }).c;
  } finally {
    db.close();
  }
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The bundle's manifest, narrowed from `unknown` to the two objects these tests read. */
function readManifest(path: string): {
  contents: Record<string, unknown>;
  hashes: Record<string, unknown>;
} {
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(raw) || !isRecord(raw["contents"]) || !isRecord(raw["hashes"])) {
    throw new Error("manifest.json lacks its contents or hashes object");
  }
  return { contents: raw["contents"], hashes: raw["hashes"] };
}

describe("backup index round trip", () => {
  test("export writes an encrypted index payload, counts its rows and leaves no plaintext copy", async () => {
    const { bundle, exportDataDir } = await exportWithIndex(7);
    const unpacked = scratch("unpacked");
    await unpackBundle(bundle, unpacked);
    expect(existsSync(join(unpacked, "index.db.enc"))).toBe(true);
    const manifest = readManifest(join(unpacked, "manifest.json"));
    expect(manifest.contents["index_included"]).toBe(true);
    expect(manifest.contents["index_rows"]).toBe(7);
    expect(manifest.hashes["index.db.enc"]).toBeString();
    // Encrypted: neither SQLite's header nor a seeded title is readable in the payload.
    const payload = readFileSync(join(unpacked, "index.db.enc"));
    expect(payload.includes(Buffer.from("SQLite format 3"))).toBe(false);
    expect(payload.includes(Buffer.from("secret title"))).toBe(false);
    expect(readdirSync(exportDataDir)).toEqual([]);
  });

  test("import with the passphrase stages the index; the next start swaps it in and keeps the old one", async () => {
    const { bundle } = await exportWithIndex(5);
    const dataDir = scratch("import-data");
    writeFileSync(join(dataDir, "nimbus.db"), "the current index");
    writeFileSync(join(dataDir, "nimbus.db-wal"), "a leftover wal");
    const vault = memVault();
    const result = await runDataImport({
      bundlePath: bundle,
      passphrase: "correct horse battery staple",
      vault,
      index: newIndex(),
      dataDir,
    });
    expect(result.indexRestorePending).toBe(true);
    expect(await vault.get("github.pat")).toBe("tok-from-backup");
    expect(itemsIn(join(dataDir, PENDING_RESTORE_NAME))).toBe(5);

    const outcome = applyPendingIndexRestore(dataDir, new Date("2026-12-12T10:00:00Z"));
    expect(outcome.kind).toBe("applied");
    expect(itemsIn(join(dataDir, "nimbus.db"))).toBe(5);
    expect(existsSync(join(dataDir, "nimbus.db-wal"))).toBe(false);
    expect(existsSync(join(dataDir, PENDING_RESTORE_NAME))).toBe(false);
    const aside = readdirSync(join(dataDir, "backups")).sort();
    expect(aside).toEqual([
      "nimbus-pre-restore-2026-12-12T10-00-00.000Z.db",
      "nimbus-pre-restore-2026-12-12T10-00-00.000Z.db-wal",
    ]);
    expect(applyPendingIndexRestore(dataDir).kind).toBe("none");
  });

  test("a failed import stages nothing and puts back the credentials it replaced", async () => {
    const { bundle } = await exportWithIndex(3);
    const dataDir = scratch("import-fail");
    const vault = memVault();
    await vault.set("github.pat", "the owner's current token");
    await expect(
      runDataImport({
        bundlePath: bundle,
        passphrase: "correct horse battery staple",
        vault,
        index: newIndex(),
        dataDir,
        injectFailureAfterVault: true,
      }),
    ).rejects.toThrow("injected failure");
    expect(await vault.get("github.pat")).toBe("the owner's current token");
    expect(readdirSync(dataDir)).toEqual([]);
  });

  test("two imports into one data folder run one after the other, so each commits its own index", async () => {
    const a = await exportWithIndex(3);
    const b = await exportWithIndex(5);
    const dataDir = scratch("import-concurrent");
    let releaseA: () => void = () => undefined;
    const aBlocked = new Promise<void>((r) => {
      releaseA = r;
    });
    const vaultA = memVault();
    const setA = vaultA.set;
    vaultA.set = async (k, v) => {
      await aBlocked; // A holds its staged index here, before committing it
      await setA(k, v);
    };
    const vaultB = memVault();
    let bTouchedVault = false;
    const getB = vaultB.get;
    vaultB.get = async (k) => {
      bTouchedVault = true;
      return getB(k);
    };
    const run = (bundle: string, vault: typeof vaultA) =>
      runDataImport({
        bundlePath: bundle,
        passphrase: "correct horse battery staple",
        vault,
        index: newIndex(),
        dataDir,
      });

    const first = run(a.bundle, vaultA);
    const second = run(b.bundle, vaultB);
    await new Promise((r) => setTimeout(r, 200));
    expect(bTouchedVault).toBe(false);
    expect(existsSync(join(dataDir, PENDING_RESTORE_NAME))).toBe(false);

    releaseA();
    await first;
    expect(itemsIn(join(dataDir, PENDING_RESTORE_NAME))).toBe(3);
    await second;
    expect(bTouchedVault).toBe(true);
    expect(itemsIn(join(dataDir, PENDING_RESTORE_NAME))).toBe(5);
  });

  test("a bundle without an index restores credentials only", async () => {
    const vault = memVault();
    await vault.set("github.pat", "tok");
    const bundle = join(scratch("out-noindex"), "b.tar.gz");
    await runDataExport({
      output: bundle,
      includeIndex: false,
      passphrase: "pw-pw-pw-pw-pw",
      vault,
      index: newIndex(),
      platform: "linux",
      nimbusVersion: "0.0.0-test",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      kdfParams: KDF,
    });
    const dataDir = scratch("import-noindex");
    const r = await runDataImport({
      bundlePath: bundle,
      passphrase: "pw-pw-pw-pw-pw",
      vault: memVault(),
      index: newIndex(),
      dataDir,
    });
    expect(r.indexRestorePending).toBe(false);
    expect(readdirSync(dataDir)).toEqual([]);
  });

  test("export refuses includeIndex without a data folder, rather than claim an index it lacks", async () => {
    await expect(
      runDataExport({
        output: join(scratch("out-refuse"), "b.tar.gz"),
        includeIndex: true,
        passphrase: "pw",
        vault: memVault(),
        index: newIndex(),
        platform: "linux",
        nimbusVersion: "0.0.0-test",
        schemaVersion: CURRENT_SCHEMA_VERSION,
        kdfParams: KDF,
      }),
    ).rejects.toThrow("needs the gateway's data folder");
  });
});
