// Phase 8 S5a-4: a requirement on `cloudhealth` with no key names `connector auth cloudhealth --token <api_key>`.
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

test("cloudhealth names connector auth with --token <api_key>", async () => {
  const [s] = await connectorRequirementStatuses({ db, vault: new MockVault() }, [
    { extensionId: "com.a", connectors: ["cloudhealth"] },
  ]);
  expect(s?.state).toBe("not_connected");
  expect(s?.fix).toEqual(["nimbus connector auth cloudhealth --token <api_key>"]);
});
