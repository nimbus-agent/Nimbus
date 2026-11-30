import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";

import { itemPrimaryKey } from "../index/item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import { createCatalogRefresher, createSchedulerCatalogRefresher } from "./catalog-refresh.ts";
import type { ProjectionSummary } from "./declared-projection.ts";

const SUMMARY: ProjectionSummary = { written: 0, unchanged: 0, removed: 0, linked: 0 };
const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("createCatalogRefresher", () => {
  test("runs the projection with loaded configs", async () => {
    const configs: readonly ServiceConfig[] = [];
    const seen: (readonly ServiceConfig[])[] = [];
    const r = createCatalogRefresher({
      debounceMs: 0,
      loadConfigs: () => configs,
      project: (c) => {
        seen.push(c);
        return SUMMARY;
      },
    });
    r.trigger();
    await tick(20);
    expect(seen).toEqual([configs]);
    r.stop();
  });

  test("a loader throw skips the projection", async () => {
    let projected = 0;
    const errors: unknown[] = [];
    const r = createCatalogRefresher({
      debounceMs: 0,
      loadConfigs: () => {
        throw new Error("bad [ci.service.x] block");
      },
      project: () => {
        projected++;
        return SUMMARY;
      },
      onError: (err) => errors.push(err),
    });
    r.trigger();
    await tick(20);
    expect(projected).toBe(0);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain("bad [ci.service.x] block");
    r.stop();
  });

  test("stop refuses later runs", async () => {
    let projected = 0;
    const r = createCatalogRefresher({
      debounceMs: 0,
      loadConfigs: () => [],
      project: () => {
        projected++;
        return SUMMARY;
      },
    });
    r.stop();
    r.trigger();
    await tick(20);
    expect(projected).toBe(0);
  });
});

describe("createSchedulerCatalogRefresher", () => {
  test("scheduler factory runs a boot pass", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-catalog-"));
    try {
      writeFileSync(
        join(dir, "nimbus.toml"),
        `[ci.service.payments]\nrepos = ["github:acme/payments"]\n`,
        "utf8",
      );
      const db = new Database(":memory:");
      runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
      const r = createSchedulerCatalogRefresher(dir, db, pino({ level: "silent" }), 0);
      await tick(50);
      const row = db
        .query("SELECT type FROM item WHERE id = ?")
        .get(itemPrimaryKey("nimbus", "service:payments")) as { type: string } | null;
      expect(row?.type).toBe("service");
      r.stop();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a malformed nimbus.toml leaves existing service items in place", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-catalog-bad-"));
    try {
      const toml = join(dir, "nimbus.toml");
      writeFileSync(
        toml,
        `[ci.service.payments]
repos = ["github:acme/payments"]
`,
        "utf8",
      );
      const db = new Database(":memory:");
      runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
      const r = createSchedulerCatalogRefresher(dir, db, pino({ level: "silent" }), 0);
      await tick(50);
      // An unknown key makes the real loader throw (it rejects unknown keys in a service block).
      writeFileSync(
        toml,
        `[ci.service.payments]
repos = ["github:acme/payments"]
not_a_key = 1
`,
        "utf8",
      );
      r.trigger();
      await tick(50);
      const row = db
        .query("SELECT type FROM item WHERE id = ?")
        .get(itemPrimaryKey("nimbus", "service:payments")) as { type: string } | null;
      expect(row?.type).toBe("service");
      r.stop();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
