import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { LocalIndex } from "../index/local-index.ts";
import { buildSyncCapabilities, type SyncCapabilityDeps } from "./sync-capabilities.ts";

function deps(): SyncCapabilityDeps {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const vault = { get: () => Promise.resolve(null) } as unknown as SyncCapabilityDeps["vault"];
  return { vault, db, depth: "full" };
}

function seed(db: Database, service: string, ext: string, type: string, parent: string | null) {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, parent_item_id)
     VALUES (?, ?, ?, ?, 't', 1, 1, ?)`,
    [`${service}:${ext}`, service, type, ext, parent],
  );
}

describe("listChildItems is scoped to the bound service", () => {
  test("returns only the bound service's rows, even under a same-named parent id", () => {
    const d = deps();
    seed(d.db, "github", "o/r#1", "pr", null);
    seed(d.db, "github", "o/r#1#review-1", "review", "github:o/r#1");
    seed(d.db, "gitlab", "x", "review", "github:o/r#1");
    const rows = buildSyncCapabilities(d, "github").listChildItems("github:o/r#1", ["review"]);
    expect(rows.map((r) => r.id)).toEqual(["github:o/r#1#review-1"]);
  });
});

describe("deleteItemById", () => {
  test("deletes the bound service's item and its children", () => {
    const d = deps();
    seed(d.db, "github", "o/r#1", "pr", null);
    seed(d.db, "github", "o/r#1#review-1", "review", "github:o/r#1");
    buildSyncCapabilities(d, "github").deleteItemById("github:o/r#1");
    expect(d.db.query("SELECT COUNT(*) AS n FROM item").get()).toEqual({ n: 0 });
  });

  test("refuses another service's id by throwing, and deletes nothing", () => {
    const d = deps();
    seed(d.db, "gitlab", "g1", "review", null);
    const caps = buildSyncCapabilities(d, "github");
    expect(() => caps.deleteItemById("gitlab:g1")).toThrow(/github/);
    expect(d.db.query("SELECT COUNT(*) AS n FROM item").get()).toEqual({ n: 1 });
  });

  test("an absent id is a no-op", () => {
    expect(() =>
      buildSyncCapabilities(deps(), "github").deleteItemById("github:none"),
    ).not.toThrow();
  });
});
