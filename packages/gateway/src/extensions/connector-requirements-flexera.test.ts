// Phase 8 S5a-4b: a requirement on `flexera` with no credential names its auth command.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { MockVault } from "../vault/mock.ts";
import { connectorRequirementStatuses } from "./connector-requirements.ts";

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
});
afterEach(() => db.close());

test("flexera names connector auth with --token and --org-id", async () => {
  const [s] = await connectorRequirementStatuses({ db, vault: new MockVault() }, [
    { extensionId: "com.a", connectors: ["flexera"] },
  ]);
  expect(s?.state).toBe("not_connected");
  expect(s?.fix).toEqual(["nimbus connector auth flexera --token <refresh_token> --org-id <id>"]);
});
