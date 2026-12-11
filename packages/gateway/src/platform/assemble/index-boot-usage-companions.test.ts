// Phase 8 S4b/S4c: boot registers the warehouse usage companions exactly while their credentials are stored, so a
// removed companion (whose keys removal deleted) stays removed.
import { describe, expect, it } from "bun:test";

import { makeInMemoryVault } from "../../../test/helpers/in-memory-vault.ts";
import { writeConnectorSecret } from "../../connectors/connector-vault.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { openMigratedMemoryDb } from "../../index/migrated-db-template.ts";
import { ensureGithubCircleCiSchedulerCompanions } from "./index-boot.ts";

async function boot(
  seed: (vault: ReturnType<typeof makeInMemoryVault>) => Promise<void>,
): Promise<{ registered: (id: string) => boolean; close: () => void }> {
  const db = openMigratedMemoryDb();
  const index = new LocalIndex(db);
  const vault = makeInMemoryVault();
  await seed(vault);
  await ensureGithubCircleCiSchedulerCompanions(index, vault);
  return {
    registered: (id) => index.persistedConnectorStatuses(id).length > 0,
    close: () => db.close(),
  };
}

describe("boot registration of the usage companions", () => {
  it("databricks_usage with the Databricks host and token; not with one of them", async () => {
    const both = await boot(async (v) => {
      await writeConnectorSecret(v, "databricks", "host", "https://dbc-1.cloud.databricks.com");
      await writeConnectorSecret(v, "databricks", "token", "dapi-x");
    });
    expect(both.registered("databricks_usage")).toBe(true);
    both.close();
    const hostOnly = await boot(async (v) => {
      await writeConnectorSecret(v, "databricks", "host", "https://dbc-1.cloud.databricks.com");
    });
    expect(hostOnly.registered("databricks_usage")).toBe(false);
    hostOnly.close();
  });

  it("snowflake_usage with the whole key pair; not with the account alone", async () => {
    const pair = await boot(async (v) => {
      await writeConnectorSecret(v, "snowflake", "account", "xy12345");
      await writeConnectorSecret(v, "snowflake", "user", "cost_reader");
      await writeConnectorSecret(v, "snowflake", "private_key", "-----BEGIN PRIVATE KEY-----");
    });
    expect(pair.registered("snowflake_usage")).toBe(true);
    pair.close();
    const accountOnly = await boot(async (v) => {
      await writeConnectorSecret(v, "snowflake", "account", "xy12345");
    });
    expect(accountOnly.registered("snowflake_usage")).toBe(false);
    accountOnly.close();
  });

  it("nothing with an empty vault", async () => {
    const empty = await boot(async () => {});
    expect(empty.registered("databricks_usage")).toBe(false);
    expect(empty.registered("snowflake_usage")).toBe(false);
    empty.close();
  });
});
