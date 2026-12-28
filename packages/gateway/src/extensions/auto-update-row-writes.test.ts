import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { insertExtensionRow, listExtensions } from "../automation/extension-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { MockVault } from "../vault/mock.ts";
import {
  extensionRowVersionWriter,
  recordDeclaredFingerprint,
  recordVerifyingKey,
} from "./auto-update-row-writes.ts";
import type { AutoUpdateInitOpts } from "./auto-update-runtime-types.ts";
import { forwardDeps } from "./dependency-store.ts";

const ID = "com.example.tool";
const key = new Uint8Array(32).fill(5);
const b64 = Buffer.from(key).toString("base64");

let db: Database;
let tmp: string;

beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  tmp = mkdtempSync(join(tmpdir(), "nimbus-rowwrites-"));
});

afterEach(() => {
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const base = {
  id: ID,
  displayName: "Tool",
  version: "1.0.0",
  description: "d",
  author: "a",
  entrypoint: "dist/index.js",
  runtime: "bun",
  permissions: { network: [], filesystem: { read: [], write: [] } },
  hitlRequired: [],
  minNimbusVersion: "0.1.0",
};

function install(manifest: Record<string, unknown> = base): void {
  const dir = join(tmp, "ext");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "nimbus.extension.json"), JSON.stringify(manifest));
  insertExtensionRow(db, {
    id: ID,
    version: "1.0.0",
    install_path: dir,
    manifest_hash: "a".repeat(64),
    entry_hash: "b".repeat(64),
    installed_at: 1,
    last_verified_at: 1,
  });
}

const row = () => listExtensions(db).find((r) => r.id === ID);

describe("publisher key fingerprint writes", () => {
  test("an applied update records the key it verified with", async () => {
    install();
    const vault = new MockVault();
    await recordVerifyingKey({ db, vault } as unknown as AutoUpdateInitOpts, ID, {
      publisherId: "acme",
      key,
      dependsOn: undefined,
    });
    expect(row()?.publisher_key_fingerprint).toBe(publisherKeyFingerprint(b64));
  });

  test("a downgrade records the restored manifest's declared key, or none", () => {
    install({
      ...base,
      publisher: { id: "acme", key: b64 },
      signature: Buffer.alloc(64, 1).toString("base64"),
    });
    recordDeclaredFingerprint(db, ID);
    expect(row()?.publisher_key_fingerprint).toBe(publisherKeyFingerprint(b64));
    writeFileSync(join(tmp, "ext", "nimbus.extension.json"), JSON.stringify(base));
    recordDeclaredFingerprint(db, ID);
    expect(row()?.publisher_key_fingerprint ?? null).toBeNull();
  });
});

describe("extensionRowVersionWriter", () => {
  test("writes the row and its dependency edges together", async () => {
    install();
    await extensionRowVersionWriter(db)(
      ID,
      "2.0.0",
      "c".repeat(64),
      "d".repeat(64),
      "e".repeat(64),
      [
        {
          id: ID,
          version: "2.0.0",
          deps: [
            { id: "com.example.dep", range: "^1.0.0", resolvedVersion: "1.0.0", registry: null },
          ],
        },
      ],
    );
    expect(row()?.version).toBe("2.0.0");
    expect(forwardDeps(db, ID).map((d) => d.id)).toEqual(["com.example.dep"]);
  });

  test("an edge that cannot be written leaves the row at its old version", async () => {
    install();
    await expect(
      extensionRowVersionWriter(db)(ID, "2.0.0", "c".repeat(64), "d".repeat(64), "e".repeat(64), [
        { id: ID, version: "2.0.0", deps: null as never },
      ]),
    ).rejects.toThrow();
    expect(row()?.version).toBe("1.0.0");
  });

  test("an id with no row changes nothing", async () => {
    await extensionRowVersionWriter(db)(
      ID,
      "2.0.0",
      "c".repeat(64),
      "d".repeat(64),
      "e".repeat(64),
    );
    expect(row()).toBeUndefined();
  });
});
