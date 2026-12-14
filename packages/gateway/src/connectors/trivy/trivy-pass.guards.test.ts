// The Trivy pass's delete guards that depend on how the roots were READ (review round 1): an
// unreadable config layer, a corrupt registered-roots.json, a root that resolved to nothing, an empty
// mount point, and a report with malformed entries. Every test seeds findings first, so "deletes
// nothing" can fail.
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resetLayeredConfigsForTests } from "../../config/layered-config.ts";
import { defaultTrivyConfig } from "../../config/trivy-toml.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { EMPTY_NIMBUS_VAULT, syncTestContext } from "../connector-sync-test-helpers.ts";
import { loadTrivyRootInputs, type TrivyRootInputs } from "./trivy-discovery.ts";
import {
  type FakeRunner,
  fakeRunner,
  itemRows,
  repoPathsOf,
  type Workspace,
  workspace,
} from "./trivy-pass.test-helpers.ts";
import { trivyFixtureReport } from "./trivy-report.test-helpers.ts";
import { createTrivySyncable } from "./trivy-syncable.ts";

let db: Database;
let w: Workspace;
let runner: FakeRunner;
let configDir = "";

beforeEach(() => {
  db = openMemoryIndexDatabase();
  w = workspace();
  runner = fakeRunner();
  configDir = join(w.base, "config");
  mkdirSync(configDir);
  resetLayeredConfigsForTests();
});
afterEach(() => {
  db.close();
  resetLayeredConfigsForTests();
  w.cleanup();
});

function scanned(...names: string[]): string[] {
  return names.map((n) => {
    const repo = w.repo(n);
    runner.scripts.set(repo, { ok: true, report: trivyFixtureReport({ wellFormed: true }) });
    return repo;
  });
}

function pass(roots: () => TrivyRootInputs) {
  return createTrivySyncable({
    config: () => ({ ...defaultTrivyConfig(), enabled: true }),
    cacheDir: join(w.base, "cache"),
    sandbox: { canConfine: () => null },
    runner,
    roots,
    remoteUrl: () => Promise.resolve(null),
  }).sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "trivy"), null);
}

/** Roots from the real loaders, re-read on every pass as production does. */
const fromConfig = () => {
  resetLayeredConfigsForTests();
  return loadTrivyRootInputs(configDir);
};

const writeToml = (paths: string[]) =>
  writeFileSync(
    join(configDir, "nimbus.toml"),
    paths.map((p) => `[[filesystem.roots]]\npath = ${JSON.stringify(p)}\n`).join("\n"),
  );

describe("the roots could not be read", () => {
  test("an unreadable config layer keeps every finding (the roots read as none, but not as emptied)", async () => {
    const [pay = "", web = ""] = scanned("pay", "web");
    writeToml([w.ws]);
    await pass(fromConfig);
    expect(repoPathsOf(db)).toEqual([pay, web]);
    writeFileSync(join(configDir, ".nimbus-profile"), "work");
    mkdirSync(join(configDir, "nimbus.work.toml"));
    expect(fromConfig().readError).toContain("nimbus.work.toml");
    const r = await pass(fromConfig);
    expect(r.itemsDeleted).toBe(0);
    expect(repoPathsOf(db)).toEqual([pay, web]);
  });

  test("an unreadable config layer keeps a dropped repo's findings even while a registered root still resolves", async () => {
    // The registered root keeps `resolvedRoots` above zero, so only the read-error guard can refuse.
    const [pay = "", web = ""] = scanned("pay", "web");
    writeToml([w.ws]);
    writeFileSync(join(configDir, "registered-roots.json"), JSON.stringify([w.ws]));
    await pass(fromConfig);
    expect(repoPathsOf(db)).toEqual([pay, web]);
    writeFileSync(join(configDir, ".nimbus-profile"), "work");
    mkdirSync(join(configDir, "nimbus.work.toml"));
    rmSync(join(web, ".git"), { recursive: true, force: true });
    const inputs = fromConfig();
    expect(inputs.readError).toContain("nimbus.work.toml");
    expect(inputs.registered).toHaveLength(1);
    const r = await pass(fromConfig);
    expect(r.itemsDeleted).toBe(0);
    expect(repoPathsOf(db)).toEqual([pay, web]);
  });

  test("a corrupt registered-roots.json keeps the findings of its repositories", async () => {
    const [pay = "", web = ""] = scanned("pay", "web");
    const other = join(w.base, "other");
    mkdirSync(other);
    writeToml([other]);
    writeFileSync(join(configDir, "registered-roots.json"), JSON.stringify([pay, web]));
    await pass(fromConfig);
    expect(repoPathsOf(db)).toEqual([pay, web]);
    // A crash mid-write leaves a truncated file; TOML still resolves a root.
    writeFileSync(join(configDir, "registered-roots.json"), `["${pay.replaceAll("\\", "\\\\")}`);
    expect(fromConfig().readError).toContain("registered-roots.json");
    const r = await pass(fromConfig);
    expect(r.itemsDeleted).toBe(0);
    expect(repoPathsOf(db)).toEqual([pay, web]);
  });

  test("an absent registered-roots.json is no roots, not an error: a dropped repo is deleted", async () => {
    const [pay = "", web = ""] = scanned("pay", "web");
    writeToml([w.ws]);
    await pass(fromConfig);
    rmSync(join(web, ".git"), { recursive: true, force: true });
    expect(fromConfig().readError).toBeUndefined();
    await pass(fromConfig);
    expect(repoPathsOf(db)).toEqual([pay]);
  });

  test("a config that names no root (or one that no longer parses into any) deletes nothing", async () => {
    const [pay = "", web = ""] = scanned("pay", "web");
    writeToml([w.ws]);
    await pass(fromConfig);
    writeFileSync(join(configDir, "nimbus.toml"), "[[filesystem.roots\npath = garbled\n");
    expect(fromConfig()).toEqual({ toml: [], registered: [] });
    const r = await pass(fromConfig);
    expect(r.itemsDeleted).toBe(0);
    expect(repoPathsOf(db)).toEqual([pay, web]);
  });
});

describe("a root that yields no repository", () => {
  test("its findings are spared (an empty mount point), while an orphan elsewhere still goes", async () => {
    const [pay = "", web = ""] = scanned("pay", "web");
    const mount = join(w.base, "mnt");
    const data = join(mount, "data");
    mkdirSync(join(data, ".git"), { recursive: true });
    runner.scripts.set(data, { ok: true, report: trivyFixtureReport({ wellFormed: true }) });
    const roots = () => ({ toml: [w.root(w.ws), w.root(mount)], registered: [] });
    await pass(roots);
    expect(repoPathsOf(db)).toEqual([data, pay, web].sort());
    rmSync(data, { recursive: true, force: true });
    rmSync(join(web, ".git"), { recursive: true, force: true });
    const r = await pass(roots);
    expect(r.itemsDeleted).toBe(4);
    expect(repoPathsOf(db)).toEqual([data, pay].sort());
  });

  test("a trivy row whose metadata is not JSON is skipped by the empty-root lookup, and the pass proceeds", async () => {
    const [pay = ""] = scanned("pay");
    const mount = join(w.base, "mnt");
    const data = join(mount, "data");
    mkdirSync(join(data, ".git"), { recursive: true });
    runner.scripts.set(data, { ok: true, report: trivyFixtureReport({ wellFormed: true }) });
    const roots = () => ({ toml: [w.root(w.ws), w.root(mount)], registered: [] });
    await pass(roots);
    // A damaged row of the same service (another type, so the item helpers never parse it).
    upsertIndexedItem(db, {
      service: "trivy",
      type: "damaged",
      externalId: "damaged",
      title: "damaged",
      modifiedAt: 1,
      syncedAt: 1,
      metadata: { repo_path: data },
    });
    db.run("UPDATE item SET metadata = ? WHERE service = 'trivy' AND type = 'damaged'", [
      "{not json",
    ]);
    rmSync(data, { recursive: true, force: true });
    const r = await pass(roots);
    expect(r.itemsDeleted).toBe(0);
    expect(repoPathsOf(db)).toEqual([data, pay].sort());
  });
});

describe("a report with malformed entries", () => {
  test("upserts what it mapped but replaces nothing for that repository", async () => {
    const [pay = ""] = scanned("pay");
    const roots = () => ({ toml: [w.root(w.ws)], registered: [] });
    await pass(roots);
    expect(itemRows(db)).toHaveLength(4);
    // The fix removes lodash, but the report also holds six malformed entries.
    runner.scripts.set(pay, {
      ok: true,
      report: trivyFixtureReport({ lodashFixed: true }),
    });
    const r = await pass(roots);
    expect(r.itemsUpserted).toBe(3);
    expect(r.itemsDeleted).toBe(0);
    expect(r.dropped?.malformed).toBe(6);
    expect(itemRows(db)).toHaveLength(4);
  });
});
