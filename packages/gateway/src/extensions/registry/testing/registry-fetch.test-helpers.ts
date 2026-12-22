import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runIndexedSchemaMigrations } from "../../../index/migrations/runner.ts";
import type { RegistryFetchDeps } from "../registry-fetch.ts";

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupRegistryFetchTests() {
  let db: Database;

  let tmp: string;

  let server: ReturnType<typeof Bun.serve> | undefined;

  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 77);
    tmp = mkdtempSync(join(tmpdir(), "nimbus-regfetch-"));
  });

  afterEach(() => {
    server?.stop(true);
    server = undefined;
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  function ledgerCount(): number {
    return (db.query("SELECT COUNT(*) AS n FROM egress_ledger").get() as { n: number }).n;
  }

  function deps(over: Partial<RegistryFetchDeps> = {}): RegistryFetchDeps {
    return {
      db,
      fetchFn: (url, init) => fetch(url, init),
      enforceAirGap: () => false,
      now: () => 1000,
      production: false,
      ...over,
    };
  }

  function serve(handler: (req: Request) => Response | Promise<Response>): string {
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
    return `http://127.0.0.1:${server.port}/reg`;
  }

  return {
    get db() {
      return db;
    },
    get tmp() {
      return tmp;
    },
    get server() {
      return server;
    },
    ledgerCount,
    deps,
    serve,
  };
}
