import { Database } from "bun:sqlite";
import { afterAll } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupHttpServerTests() {
  /**
   * Per-test DBs used to be built by replaying the whole migration chain inside every
   * `beforeEach` — up to CURRENT_SCHEMA_VERSION migrations per test across ~50 tests. That cost
   * ~114 s on the Windows CI runner (20 % of the entire gateway suite) and was a large part of
   * why the job reached its wall-clock cap. Each distinct DB shape is now migrated ONCE into a
   * module-scoped template file and copied per test: every test still gets its own pristine
   * file, so isolation is unchanged, but the per-test cost is a file copy rather than a
   * migration replay.
   *
   * Copying the bare `.db` is sufficient: `runIndexedSchemaMigrations` never switches the
   * database to WAL, so a closed template leaves no `-wal`/`-shm` sidecar holding pages that
   * the copy would miss.
   */
  const templateDir = mkdtempSync(join(tmpdir(), "nimbus-http-server-templates-"));

  const dbTemplates = new Map<string, string>();

  afterAll(() => {
    try {
      rmSync(templateDir, { recursive: true, force: true });
    } catch {
      /* non-fatal */
    }
  });

  /** Materialize `dbPath` from a lazily-built, cached template for `shape`. */
  function materializeDb(
    dbPath: string,
    shape: string,
    build: (templatePath: string) => void,
  ): void {
    let template = dbTemplates.get(shape);
    if (template === undefined) {
      template = join(templateDir, `${shape}.db`);
      build(template);
      dbTemplates.set(shape, template);
    }
    copyFileSync(template, dbPath);
  }

  function makeEmptyDb(dbPath: string, targetVersion = 28): void {
    materializeDb(dbPath, `empty-v${targetVersion}`, (templatePath) => {
      const db = new Database(templatePath);
      runIndexedSchemaMigrations(db, targetVersion);
      db.close();
    });
  }

  return { materializeDb, makeEmptyDb };
}
