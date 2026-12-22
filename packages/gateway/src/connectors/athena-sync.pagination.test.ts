import { expect, test } from "bun:test";
import { createAthenaSyncable, type RunAwsCli } from "./athena-sync.ts";
import {
  createMemoryIndexDb,
  describeWithFetchRestore,
  expectServiceItemCount,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import {
  awsVault,
  catalogsPage,
  databasesPage,
  opts,
  tablesPage,
} from "./testing/athena-sync.test-helpers.ts";

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describeWithFetchRestore("athena-sync", () => {
  // ─── collectPaged cap reached in collectPageIds ─────────────────────────
  // Covers line 98-99: items.length >= cap → return early inside loop
  test("collectPageIds respects cap and stops collecting", async () => {
    // We test this indirectly via MAX_DATABASES_PER_CATALOG (200).
    // Easier to test through MAX_CATALOGS (50): put 51 catalogs in one page.
    const db = createMemoryIndexDb();
    const manyNames = Array.from({ length: 51 }, (_, i) => `cat${i}`);
    const bigPage = catalogsPage(manyNames);
    // Return no databases for each catalog that proceeds
    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "list-data-catalogs") return { ok: true, text: bigPage };
      if (args[1] === "list-databases") return { ok: true, text: databasesPage([]) };
      return { ok: false, text: "" };
    };
    const sync = createAthenaSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "athena"), null);
    // Only MAX_CATALOGS=50 entries are accepted, 51st is dropped
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toContain("nimbus-athena1:");
  });

  // ─── collectPageIds: entry maps to null id → skipped ────────────────────
  // Covers line 102: id===null → not pushed
  test("collectPageIds skips entries where idOf returns null", async () => {
    const db = createMemoryIndexDb();
    // Mix: one valid entry + one that returns null (empty CatalogName)
    const mixedBody = JSON.stringify({
      DataCatalogsSummary: [
        { CatalogName: "" }, // → catalogNameOf returns null
        { CatalogName: "real-cat" }, // → valid
      ],
    });
    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "list-data-catalogs") return { ok: true, text: mixedBody };
      if (args[1] === "list-databases") return { ok: true, text: databasesPage(["db1"]) };
      if (args[1] === "list-table-metadata") return { ok: true, text: tablesPage(["t1"]) };
      return { ok: false, text: "" };
    };
    const sync = createAthenaSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "athena"), null);
    // Only "real-cat" proceeded → 1 table upserted
    expect(r.itemsUpserted).toBe(1);
  });

  // ─── collectPaged: page > 0 error breaks loop (not firstPageFailed) ──────
  // Covers line 132: page===0 branch (false) → break (not firstPageFailed return)
  test("stops paginating when a subsequent page fails (not firstPageFailed)", async () => {
    const db = createMemoryIndexDb();
    // Second catalog page (page>0) fails — first page already collected cats
    let catalogCall = 0;
    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "list-data-catalogs") {
        catalogCall += 1;
        if (catalogCall === 1) {
          return { ok: true, text: catalogsPage(["cat1"], "next-tok") };
        }
        // Second page fails (page=1, not page 0) → breaks
        return { ok: false, text: "" };
      }
      if (args[1] === "list-databases") return { ok: true, text: databasesPage(["db1"]) };
      if (args[1] === "list-table-metadata") return { ok: true, text: tablesPage(["tbl1"]) };
      return { ok: false, text: "" };
    };
    const sync = createAthenaSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "athena"), null);
    // cat1/db1/tbl1 was collected from the first page before second-page error
    expect(r.itemsUpserted).toBe(1);
    expect(r.cursor).toContain("nimbus-athena1:");
  });

  // ─── upsertTablePage: hit MAX_TABLES_PER_DATABASE cap ───────────────────
  // Covers line 167-168: seen >= MAX_TABLES_PER_DATABASE → break
  test("upsertTablePage respects MAX_TABLES_PER_DATABASE cap", async () => {
    const db = createMemoryIndexDb();
    // Provide 501 tables in one page — cap is 500
    const manyTables = Array.from({ length: 501 }, (_, i) => ({
      Name: `table_${i}`,
      TableType: "EXTERNAL_TABLE",
    }));
    const bigTableBody = JSON.stringify({ TableMetadataList: manyTables });
    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "list-data-catalogs") return { ok: true, text: catalogsPage(["cat1"]) };
      if (args[1] === "list-databases") return { ok: true, text: databasesPage(["db1"]) };
      if (args[1] === "list-table-metadata") return { ok: true, text: bigTableBody };
      return { ok: false, text: "" };
    };
    const sync = createAthenaSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "athena"), null);
    // MAX_TABLES_PER_DATABASE = 500, 501st is dropped
    expect(r.itemsUpserted).toBe(500);
    expectServiceItemCount(db, "athena", 500);
  });

  // ─── pagination: NextToken causes a second catalog page ──────────────────
  test("follows NextToken to fetch additional catalog pages", async () => {
    const db = createMemoryIndexDb();
    let catalogCall = 0;
    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "list-data-catalogs") {
        catalogCall += 1;
        if (catalogCall === 1) return { ok: true, text: catalogsPage(["cat1"], "tok-2") };
        return { ok: true, text: catalogsPage(["cat2"]) }; // no NextToken → stop
      }
      if (args[1] === "list-databases") return { ok: true, text: databasesPage(["db1"]) };
      if (args[1] === "list-table-metadata") return { ok: true, text: tablesPage(["tbl1"]) };
      return { ok: false, text: "" };
    };
    const sync = createAthenaSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "athena"), null);
    // cat1 + cat2 both contribute 1 table each = 2 upserts
    expect(catalogCall).toBe(2);
    expect(r.itemsUpserted).toBe(2);
  });

  // ─── pagination: NextToken for tables ────────────────────────────────────
  test("follows NextToken to fetch additional table pages", async () => {
    const db = createMemoryIndexDb();
    let tableCall = 0;
    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "list-data-catalogs") return { ok: true, text: catalogsPage(["cat1"]) };
      if (args[1] === "list-databases") return { ok: true, text: databasesPage(["db1"]) };
      if (args[1] === "list-table-metadata") {
        tableCall += 1;
        if (tableCall === 1) return { ok: true, text: tablesPage(["tbl1"], "table-tok") };
        return { ok: true, text: tablesPage(["tbl2"]) };
      }
      return { ok: false, text: "" };
    };
    const sync = createAthenaSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "athena"), null);
    expect(tableCall).toBe(2);
    expect(r.itemsUpserted).toBe(2);
  });

  // ─── nextToken: NextToken is present but empty string → stops ────────────
  // Covers nextToken line 53: tok === "" → null
  test("treats empty-string NextToken as end of pages", async () => {
    const db = createMemoryIndexDb();
    let catalogCall = 0;
    const runner: RunAwsCli = async (_ctx, args) => {
      if (args[1] === "list-data-catalogs") {
        catalogCall += 1;
        // NextToken is empty string → nextToken() returns null → loop breaks
        return {
          ok: true,
          text: JSON.stringify({ DataCatalogsSummary: [{ CatalogName: "cat1" }], NextToken: "" }),
        };
      }
      if (args[1] === "list-databases") return { ok: true, text: databasesPage([]) };
      return { ok: false, text: "" };
    };
    const sync = createAthenaSyncable(opts(runner));
    const r = await sync.sync(syncTestContext(db, awsVault(), "athena"), null);
    // Loop should NOT fetch a second page since NextToken="" → null
    expect(catalogCall).toBe(1);
    expect(r.itemsUpserted).toBe(0);
  });
});
