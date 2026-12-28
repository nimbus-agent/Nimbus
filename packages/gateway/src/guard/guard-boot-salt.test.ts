import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { bootGuard, bootGuardContext } from "./guard-boot.ts";
import { getGuardContext, setGuardContext } from "./guard-context.ts";
import { guardStatus, isGuardRebuildRunning } from "./guard-rebuild.ts";
import { GUARD_FINGERPRINT_SALT } from "./guard-salt.ts";
import { setGuardStaleRepair } from "./stale-repair.ts";

let dir: string;
let db: Database;

beforeEach(() => {
  setGuardContext(undefined);
  dir = mkdtempSync(join(tmpdir(), "nimbus-guard-boot-salt-"));
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
});

afterEach(() => {
  setGuardContext(undefined);
  setGuardStaleRepair(undefined);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function vaultOf(failSet: boolean): { vault: NimbusVault; store: Map<string, string> } {
  const store = new Map<string, string>();
  const vault: NimbusVault = {
    get: async (k) => store.get(k) ?? null,
    set: async (k, v) => {
      if (failSet) throw new Error("keychain unavailable");
      store.set(k, v);
    },
    delete: async (k) => {
      store.delete(k);
    },
    listKeys: async () => [...store.keys()],
  };
  return { vault, store };
}

function addItems(n: number): void {
  for (let i = 1; i <= n; i++) {
    db.query(
      "INSERT INTO item (id, service, type, external_id, title, body, modified_at, synced_at) VALUES (?, 'zendesk', 'ticket', ?, 'T', ?, 1, 1)",
    ).run(`zd:${String(i)}`, `x${String(i)}`, `c${String(i)}@cust.com`);
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 400 && isGuardRebuildRunning(); i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("bootGuard stores a fresh salt, sets the context from it and returns it", async () => {
  const { vault, store } = vaultOf(false);
  const salt = await bootGuard(db, vault, dir, []);
  expect(salt).toHaveLength(32);
  expect(Buffer.from(store.get(GUARD_FINGERPRINT_SALT) ?? "", "base64")).toEqual(Buffer.from(salt));
  expect(getGuardContext()?.salt).toEqual(salt);
  // A second boot reuses the stored salt.
  expect(await bootGuard(db, vault, dir, [])).toEqual(salt);
});

test("bootGuard fails closed when the salt cannot be written: it throws and sets no context", async () => {
  const { vault } = vaultOf(true);
  const err = await bootGuard(db, vault, dir, []).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toContain("GATEWAY will not start");
  expect((err as Error).message).toContain("keychain unavailable");
  expect(getGuardContext()).toBeUndefined();
});

test("the owner's git email counts as an own address; an empty or missing one does not", async () => {
  const salt = new Uint8Array(32).fill(3);
  await bootGuardContext(db, dir, salt, [], undefined, {
    readGitEmail: async () => "  Owner@Acme.io \n",
  });
  expect(getGuardContext()?.own.domains.has("acme.io")).toBe(true);
  for (const email of ["   ", null]) {
    setGuardContext(undefined);
    await bootGuardContext(db, dir, salt, [], undefined, { readGitEmail: async () => email });
    expect(getGuardContext()?.own.domains.has("acme.io")).toBe(false);
  }
});

test("a boot rebuild that throws is logged, releases the flag, and leaves the rows out of date", async () => {
  addItems(1);
  db.run("DROP TABLE guard_fp");
  const lines: string[] = [];
  const log = { info: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
  await bootGuardContext(db, dir, new Uint8Array(32).fill(4), [], log as never, {
    readGitEmail: async () => null,
  });
  expect(lines.some((l) => l.startsWith("guard: fingerprint rebuild failed:"))).toBe(true);
  expect(isGuardRebuildRunning()).toBe(false);
  expect(db.query("SELECT value FROM guard_meta WHERE key = 'built_at'").get()).toBeNull();
  expect(guardStatus(db).stale).toBe(true);
});

test("a boot rebuild under a new salt whose first transaction throws leaves the old build stale", async () => {
  addItems(1);
  const log = { info: () => {}, error: () => {} };
  await bootGuardContext(db, dir, new Uint8Array(32).fill(4), [], log as never, {
    readGitEmail: async () => null,
  });
  expect(guardStatus(db).stale).toBe(false);
  // The new salt makes the rebuild wipe `guard_fp` in its first transaction; that throws and rolls
  // back its in-progress flag, so only the stale mark written after it keeps the old rows out of date.
  db.run("DROP TABLE guard_fp");
  setGuardContext(undefined);
  await bootGuardContext(db, dir, new Uint8Array(32).fill(5), [], log as never, {
    readGitEmail: async () => null,
  });
  expect(db.query("SELECT value FROM guard_meta WHERE key = 'built_at'").get()).not.toBeNull();
  expect(
    db.query("SELECT value FROM guard_meta WHERE key = 'rebuild_in_progress'").get(),
  ).toBeNull();
  expect(guardStatus(db).stale).toBe(true);
});

test("a background rebuild that throws is logged and releases the flag", async () => {
  addItems(3);
  const lines: string[] = [];
  const log = { info: (m: string) => lines.push(m), error: (m: string) => lines.push(m) };
  await bootGuardContext(db, dir, new Uint8Array(32).fill(4), [], log as never, {
    budgetMs: 0,
    batchSize: 1,
    readGitEmail: async () => null,
  });
  expect(lines.some((l) => l.includes("continues in the background"))).toBe(true);
  db.run("DROP TABLE guard_fp"); // the background run's next batch fails
  await settle();
  expect(isGuardRebuildRunning()).toBe(false);
  expect(lines.some((l) => l.startsWith("guard: fingerprint rebuild failed:"))).toBe(true);
  expect(guardStatus(db).stale).toBe(true);
});

test("without a logger a boot rebuild still runs to completion", async () => {
  addItems(2);
  await bootGuardContext(db, dir, new Uint8Array(32).fill(4), [], undefined, {
    readGitEmail: async () => null,
  });
  expect(db.query("SELECT value FROM guard_meta WHERE key = 'built_at'").get()).not.toBeNull();
  expect(isGuardRebuildRunning()).toBe(false);
});
