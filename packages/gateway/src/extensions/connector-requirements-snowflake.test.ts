// Phase 8 S4b: `connector auth snowflake` stores only the usage-attribution key pair, so a requirement on the MCP
// `snowflake` connector still names one `vault set` per MCP key, never `connector auth snowflake --token`.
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

test("a requirement on the MCP snowflake connector names its vault keys, not the usage key pair", async () => {
  const [s] = await connectorRequirementStatuses({ db, vault: new MockVault() }, [
    { extensionId: "com.a", connectors: ["snowflake"] },
  ]);
  expect(s?.state).toBe("not_connected");
  expect(s?.fix).toEqual([
    "nimbus vault set snowflake.account",
    "nimbus vault set snowflake.oauth_token",
    "nimbus vault set snowflake.key_pair_jwt",
  ]);
  expect(s?.interactive).toBe(false);
});
