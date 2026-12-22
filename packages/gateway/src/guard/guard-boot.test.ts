import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { markGuardStaleAndRepair, refreshItemFingerprints } from "./fingerprints.ts";
import { bootGuardContext } from "./guard-boot.ts";
import { getGuardContext, reloadGuardOwnDomains, setGuardContext } from "./guard-context.ts";
import { guardHash } from "./guard-hash.ts";
import { guardNeedsRebuild, guardSaltId, isGuardRebuildRunning } from "./guard-rebuild.ts";
import { setGuardStaleRepair } from "./stale-repair.ts";

beforeEach(() => setGuardContext(undefined));
afterEach(() => {
  setGuardContext(undefined);
  setGuardStaleRepair(undefined);
});

test("boot sets the context from the salt and the configured own domains", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-guard-boot-"));
  try {
    writeFileSync(join(dir, "nimbus.toml"), '[guard]\nown_domains = ["acme.io"]\n');
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const salt = new Uint8Array(32).fill(5);
    const stops: Array<() => void> = [];
    await bootGuardContext(db, dir, salt, stops);
    expect(getGuardContext()?.salt).toEqual(salt);
    expect(getGuardContext()?.own.domains.has("acme.io")).toBe(true);
    // The remembered configured domains survive a reload.
    reloadGuardOwnDomains(db);
    expect(getGuardContext()?.own.domains.has("acme.io")).toBe(true);
    // I4: shutdown stops do NOT clear the context: a sync still indexing then keeps fingerprinting.
    for (const stop of stops) stop();
    expect(getGuardContext()?.salt).toEqual(salt);
    refreshItemFingerprints(db, "zd:9", {
      service: "zendesk",
      type: "ticket",
      title: "t",
      body: "late@cust.com",
    });
    expect(
      (db.query("SELECT COUNT(*) AS n FROM guard_fp WHERE item_id = 'zd:9'").get() as { n: number })
        .n,
    ).toBe(1);
    expect(db.query("SELECT 1 FROM guard_meta WHERE key = 'stale'").get()).toBeNull();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("boot rebuilds fingerprints when never built, and not again when current", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-guard-boot-"));
  try {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    db.query(
      "INSERT INTO item (id, service, type, external_id, title, body, modified_at, synced_at) VALUES ('zd:1', 'zendesk', 'ticket', 'x', 'T', 'jane@cust.com', 1, 1)",
    ).run();
    const salt = new Uint8Array(32).fill(5);
    const lines: string[] = [];
    const log = { info: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
    await bootGuardContext(db, dir, salt, [], log as never);
    const n = () => (db.query("SELECT COUNT(*) AS n FROM guard_fp").get() as { n: number }).n;
    expect(n()).toBe(1);
    expect(lines.some((l) => l.includes("rebuilt"))).toBe(true);
    db.query("DELETE FROM guard_fp").run();
    await bootGuardContext(db, dir, salt, []);
    expect(n()).toBe(0); // current: not rebuilt
    db.query("INSERT OR REPLACE INTO guard_meta (key, value) VALUES ('stale', '1')").run();
    await bootGuardContext(db, dir, salt, []);
    expect(n()).toBe(1);
    expect(db.query("SELECT 1 FROM guard_meta WHERE key = 'stale'").get()).toBeNull();
    const other = new Uint8Array(32).fill(6);
    await bootGuardContext(db, dir, other, []); // another salt
    expect(db.query("SELECT value FROM guard_meta WHERE key = 'salt_id'").get()).toEqual({
      value: guardSaltId(other),
    });
    expect(n()).toBe(1);
    const row = db.query("SELECT hash FROM guard_fp").get() as { hash: Uint8Array };
    expect([...row.hash]).toEqual([...guardHash(other, "email", "jane@cust.com")]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a rebuild over the boot budget continues in the background and then completes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-guard-boot-"));
  try {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    for (const i of [1, 2, 3]) {
      db.query(
        "INSERT INTO item (id, service, type, external_id, title, body, modified_at, synced_at) VALUES (?, 'zendesk', 'ticket', ?, 'T', ?, 1, 1)",
      ).run(`zd:${i}`, `x${i}`, `c${i}@cust.com`);
    }
    const lines: string[] = [];
    const log = { info: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
    const salt = new Uint8Array(32).fill(5);
    await bootGuardContext(db, dir, salt, [], log as never, { budgetMs: 0, batchSize: 1 });
    // Boot returned before the build finished: stale, with a cursor.
    const meta = (k: string) =>
      (db.query("SELECT value FROM guard_meta WHERE key = ?").get(k) as { value: string } | null)
        ?.value ?? null;
    expect(meta("built_at")).toBeNull();
    expect(meta("rebuild_in_progress")).toBe("1");
    expect(lines.some((l) => l.includes("continues in the background"))).toBe(true);
    expect(isGuardRebuildRunning()).toBe(true);
    for (let i = 0; i < 200 && isGuardRebuildRunning(); i++)
      await new Promise((r) => setTimeout(r, 5));
    expect(isGuardRebuildRunning()).toBe(false);
    expect(meta("built_at")).not.toBeNull();
    expect(meta("rebuild_in_progress")).toBeNull();
    expect((db.query("SELECT COUNT(*) AS n FROM guard_fp").get() as { n: number }).n).toBe(3);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shutdown aborts a rebuild running in the background", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-guard-boot-"));
  try {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    for (const i of [1, 2, 3]) {
      db.query(
        "INSERT INTO item (id, service, type, external_id, title, body, modified_at, synced_at) VALUES (?, 'zendesk', 'ticket', ?, 'T', 'b', 1, 1)",
      ).run(`zd:${i}`, `x${i}`);
    }
    const stops: Array<() => void> = [];
    await bootGuardContext(db, dir, new Uint8Array(32).fill(5), stops, undefined, {
      budgetMs: 0,
      batchSize: 1,
    });
    expect(isGuardRebuildRunning()).toBe(true);
    for (const stop of stops) stop();
    for (let i = 0; i < 200 && isGuardRebuildRunning(); i++)
      await new Promise((r) => setTimeout(r, 5));
    expect(isGuardRebuildRunning()).toBe(false);
    expect(db.query("SELECT value FROM guard_meta WHERE key = 'built_at'").get()).toBeNull(); // stopped before the end: still out of date, resumable
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C1: a boot over long bodies stops on its budget inside the first batch and resumes to the same rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-guard-boot-"));
  try {
    const mk = (): Database => {
      const d = new Database(":memory:");
      runIndexedSchemaMigrations(d, CURRENT_SCHEMA_VERSION);
      for (const i of [1, 2, 3, 4]) {
        const words = Array.from({ length: 4000 }, (_, w) => `t${String(i)}w${String(w)}`).join(
          " ",
        );
        d.query(
          "INSERT INTO item (id, service, type, external_id, title, body, modified_at, synced_at) VALUES (?, 'zendesk', 'ticket', ?, 'T', ?, 1, 1)",
        ).run(`zd:${String(i)}`, `x${String(i)}`, `c${String(i)}@cust.com ${words}`);
      }
      return d;
    };
    const rows = (d: Database): string =>
      JSON.stringify(
        d.query("SELECT hex(hash) AS h, kind, item_id FROM guard_fp ORDER BY 1, 2, 3").all(),
      );
    const salt = new Uint8Array(32).fill(5);
    const reference = mk();
    await bootGuardContext(reference, dir, salt, []);
    const db = mk();
    const stops: Array<() => void> = [];
    // The default batch (500) holds all four items; the budget still stops after the first, and the
    // background run (one item per slice here) is aborted at shutdown before it ends.
    await bootGuardContext(db, dir, salt, stops, undefined, { budgetMs: 0, sliceMs: 0 });
    for (const stop of stops) stop(); // shutdown: abort the background run
    for (let i = 0; i < 200 && isGuardRebuildRunning(); i++)
      await new Promise((r) => setTimeout(r, 5));
    const cursor = db.query("SELECT value FROM guard_meta WHERE key = 'rebuild_cursor'").get() as {
      value: string;
    } | null;
    expect(cursor?.value).not.toBe("zd:4");
    expect(db.query("SELECT value FROM guard_meta WHERE key = 'built_at'").get()).toBeNull();
    await bootGuardContext(db, dir, salt, []); // the next boot resumes
    for (let i = 0; i < 200 && isGuardRebuildRunning(); i++)
      await new Promise((r) => setTimeout(r, 5));
    expect(rows(db)).toBe(rows(reference));
    reference.close();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M-11: a stale mark at runtime starts the background rebuild, which clears it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-guard-boot-"));
  try {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    db.query(
      "INSERT INTO item (id, service, type, external_id, title, body, modified_at, synced_at) VALUES ('zd:1', 'zendesk', 'ticket', 'x', 'T', 'jane@cust.com', 1, 1)",
    ).run();
    const salt = new Uint8Array(32).fill(5);
    const lines: string[] = [];
    const log = { info: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
    await bootGuardContext(db, dir, salt, [], log as never);
    expect(guardNeedsRebuild(db, salt)).toBe(false);
    markGuardStaleAndRepair(db);
    expect(guardNeedsRebuild(db, salt)).toBe(true);
    for (let i = 0; i < 200 && guardNeedsRebuild(db, salt); i++) await Bun.sleep(10);
    expect(guardNeedsRebuild(db, salt)).toBe(false);
    expect(lines.some((l) => l.includes("marked stale; rebuilding"))).toBe(true);
    // A second mark within the interval waits: nothing starts now.
    markGuardStaleAndRepair(db);
    await Bun.sleep(30);
    expect(guardNeedsRebuild(db, salt)).toBe(true);
    expect(isGuardRebuildRunning()).toBe(false);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M-11: after shutdown a stale mark starts nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-guard-boot-"));
  try {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const salt = new Uint8Array(32).fill(5);
    const stops: Array<() => void> = [];
    await bootGuardContext(db, dir, salt, stops);
    for (const stop of stops) stop();
    markGuardStaleAndRepair(db);
    await Bun.sleep(30);
    expect(guardNeedsRebuild(db, salt)).toBe(true);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
