import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { bootGuardContext } from "./guard-boot.ts";
import { getGuardContext, reloadGuardOwnDomains, setGuardContext } from "./guard-context.ts";

afterEach(() => setGuardContext(undefined));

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
    for (const stop of stops) stop();
    expect(getGuardContext()).toBeUndefined();
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
