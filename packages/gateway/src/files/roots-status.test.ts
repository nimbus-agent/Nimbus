/**
 * Whether a folder adds anything, read from the counts each folder pass keeps with its sync cursor.
 * The passes here are the real syncables, run twice: the second run changes nothing, and must still
 * say what is there.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { NimbusFilesystemRootToml } from "../config/filesystem-toml.ts";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "../connectors/connector-sync-test-helpers.ts";
import { createFilesystemV2Syncable } from "../connectors/filesystem-v2-sync.ts";
import {
  decodeNimbusJsonCursorObject,
  encodeNimbusJsonCursor,
} from "../connectors/nimbus-json-cursor.ts";
import { createObsidianSyncable } from "../connectors/obsidian-sync.ts";
import { DEFAULT_OPENAPI_CONFIG } from "../connectors/openapi-indexer-config.ts";
import { createOpenapiIndexerSyncable } from "../connectors/openapi-indexer-sync.ts";
import {
  clearSchedulerCursor,
  loadSchedulerState,
  setSchedulerCursor,
  upsertSchedulerRegistration,
} from "../sync/scheduler-store.ts";
import type { Syncable } from "../sync/types.ts";
import { filesystemRootsStatus } from "./roots-status.ts";

const FS_CURSOR = "nimbus-fsv2:";
const SPEC = join(import.meta.dir, "..", "..", "test", "fixtures", "openapi", "petstore-3.0.yaml");

let base: string;
let configDir: string;
let root: string;
let db: Database;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "nimbus-roots-status-"));
  configDir = join(base, "cfg");
  root = join(base, "folder");
  mkdirSync(configDir);
  mkdirSync(root);
  db = createMemoryIndexDb();
});

afterEach(() => {
  db.close();
  rmSync(base, { recursive: true, force: true, maxRetries: 3 });
});

function configure(path: string, extra = ""): NimbusFilesystemRootToml {
  writeFileSync(
    join(configDir, "nimbus.toml"),
    `[[filesystem.roots]]\npath = "${path.replaceAll("\\", "/")}"\n${extra}`,
  );
  return {
    path,
    gitAware: true,
    codeIndex: extra.includes("code_index = true"),
    dependencyGraph: true,
    mediaIndex: false,
    exclude: [".git"],
  };
}

/** One pass from the stored cursor, which is stored again: what the scheduler does. */
async function pass(syncable: Syncable): Promise<void> {
  const id = syncable.serviceId;
  upsertSchedulerRegistration(db, id, syncable.defaultIntervalMs, Date.now(), false);
  const cursor = loadSchedulerState(db, id)?.cursor ?? null;
  const ctx = syncTestContext(db, EMPTY_NIMBUS_VAULT, id as Parameters<typeof syncTestContext>[2]);
  const result = await syncable.sync(ctx, cursor);
  if (result.cursor !== null) setSchedulerCursor(db, id, result.cursor);
}

/** New syncables every call, so nothing but the database carries over (a restart). */
async function allPasses(rootCfg: NimbusFilesystemRootToml): Promise<void> {
  await pass(createFilesystemV2Syncable({ roots: [rootCfg] }));
  await pass(createObsidianSyncable({ roots: [rootCfg] }));
  await pass(createOpenapiIndexerSyncable({ roots: [rootCfg], config: DEFAULT_OPENAPI_CONFIG }));
}

const status = () => filesystemRootsStatus(db, configDir)[0];

function git(...args: string[]): void {
  const done = Bun.spawnSync(
    ["git", "-C", root, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
    { windowsHide: true },
  );
  expect(done.exitCode).toBe(0);
}

describe("filesystemRootsStatus", () => {
  test("before any pass the folder is not scanned; after all of them, a plain folder adds nothing", async () => {
    const cfg = configure(root);
    writeFileSync(join(root, "notes.txt"), "x");
    expect(status()?.state).toBe("not_scanned");

    await pass(createFilesystemV2Syncable({ roots: [cfg] }));
    expect(status()?.state).toBe("not_scanned");

    await allPasses(cfg);
    expect(status()).toMatchObject({ path: root, state: "nothing", codeIndex: false });
    await allPasses(cfg);
    expect(status()?.state).toBe("nothing");
  });

  test("an unchanged repository keeps its count on the second run", async () => {
    const cfg = configure(root);
    writeFileSync(join(root, "README.md"), "x");
    git("init", "-q", "-b", "main");
    git("add", "README.md");
    git("commit", "-q", "-m", "first");
    await allPasses(cfg);
    await allPasses(cfg);
    expect(status()).toMatchObject({ state: "found", found: { commits: 1 } });
  });

  test("unchanged source files keep their symbol and import counts", async () => {
    const cfg = configure(root, "code_index = true\n");
    writeFileSync(join(root, "a.ts"), 'import x from "y";\nexport function one() {}\n');
    await allPasses(cfg);
    const first = status()?.found;
    expect(first?.["symbols"]).toBeGreaterThan(0);
    expect(first?.["imports"]).toBe(1);
    await allPasses(cfg);
    expect(status()?.found).toEqual(first ?? {});
  });

  test("a vault", async () => {
    const cfg = configure(root);
    mkdirSync(join(root, ".obsidian"));
    writeFileSync(join(root, "note.md"), "# hello\n");
    await allPasses(cfg);
    await allPasses(cfg);
    expect(status()).toMatchObject({ state: "found", found: { notes: 1 } });
  });

  test("an API description on its second run", async () => {
    const cfg = configure(root);
    copyFileSync(SPEC, join(root, "openapi.yaml"));
    await allPasses(cfg);
    const first = status()?.found["endpoints"];
    expect(first).toBeGreaterThan(0);
    await allPasses(cfg);
    expect(status()).toMatchObject({ state: "found", found: { endpoints: first ?? 0 } });
  });

  test("the counts are read back after a restart, and go with a cleared cursor", async () => {
    const cfg = configure(root);
    copyFileSync(SPEC, join(root, "openapi.yaml"));
    await allPasses(cfg);
    const before = filesystemRootsStatus(db, configDir);
    expect(filesystemRootsStatus(db, configDir)).toEqual(before);
    for (const id of ["filesystem", "obsidian", "openapi"]) clearSchedulerCursor(db, id);
    expect(status()).toMatchObject({ state: "not_scanned", found: {} });
  });

  /** The stored cursors as an earlier version wrote them: what was read, without any count. */
  function forgetCounts(): void {
    const read = (id: string): string | null => loadSchedulerState(db, id)?.cursor ?? null;
    const fs = { ...decodeNimbusJsonCursorObject(read("filesystem"), FS_CURSOR) };
    for (const key of ["found", "codeCounts", "importCounts"]) delete fs[key];
    setSchedulerCursor(db, "filesystem", encodeNimbusJsonCursor(FS_CURSOR, fs));
    const { tip } = JSON.parse(read("openapi") ?? "{}") as { tip: number };
    setSchedulerCursor(db, "openapi", JSON.stringify({ tip }));
  }

  test("counts an earlier version did not keep are counted, not guessed", async () => {
    const cfg = configure(root, "code_index = true\n");
    writeFileSync(join(root, "plain.ts"), "const x = 1;\n");
    const empty = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "t", version: "1" },
      paths: {},
    });
    writeFileSync(join(root, "openapi.json"), empty);
    await allPasses(cfg);
    forgetCounts();
    await allPasses(cfg);
    expect(status()?.state).toBe("nothing");

    writeFileSync(join(root, "a.ts"), 'import x from "y";\nexport function one() {}\n');
    mkdirSync(join(root, "api"));
    copyFileSync(SPEC, join(root, "api", "openapi.yaml"));
    await allPasses(cfg);
    const found = status()?.found;
    expect(found).toMatchObject({ symbols: 1, imports: 1, endpoints: 2 });
    forgetCounts();
    await allPasses(cfg);
    expect(status()?.found).toEqual(found ?? {});
  });

  test("a folder that cannot be read keeps its API count, and is counted again once it can", async () => {
    const cfg = configure(root);
    const openapi = (): Promise<void> =>
      pass(createOpenapiIndexerSyncable({ roots: [cfg], config: DEFAULT_OPENAPI_CONFIG }));
    copyFileSync(SPEC, join(root, "openapi.yaml"));
    await openapi();
    expect(status()?.found).toEqual({ endpoints: 2 });

    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    writeFileSync(root, ""); // it exists, and listing it fails on every system
    await openapi();
    await openapi();
    expect(status()).toMatchObject({ state: "found", found: { endpoints: 2 } });

    rmSync(root);
    mkdirSync(root); // readable and empty: now nothing is there
    await openapi();
    expect(status()?.found).toEqual({ endpoints: 0 });
    copyFileSync(SPEC, join(root, "openapi.yaml"));
    await openapi();
    expect(status()?.found).toEqual({ endpoints: 2 });
  });

  test("a folder never read is not said to add nothing", async () => {
    const cfg = configure(root);
    rmSync(root, { recursive: true });
    writeFileSync(root, "");
    await pass(createOpenapiIndexerSyncable({ roots: [cfg], config: DEFAULT_OPENAPI_CONFIG }));
    expect(status()).toMatchObject({ state: "not_scanned", found: {} });
  });

  test("a missing folder is missing, not one that adds nothing", () => {
    configure(join(base, "gone"));
    expect(status()?.state).toBe("missing");
  });

  test("no folder configured", () => {
    expect(filesystemRootsStatus(db, configDir)).toEqual([]);
  });
});
