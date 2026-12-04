import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { dispatchItemsRpc, ItemsRpcError } from "../ipc/items-rpc.ts";
import type { ClientKind } from "../ipc/server/client-kind.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function seeded(): Database {
  const db = new Database(":memory:");
  dbs.push(db);
  runIndexedSchemaMigrations(db, 113);
  db.run(
    "INSERT INTO item (id, service, type, external_id, title, metadata, modified_at, synced_at) VALUES ('github:pr1', 'github', 'pr', 'e1', 'T', '{}', 1, 1)",
  );
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, parent_item_id, metadata, modified_at, synced_at)
     VALUES ('github:r1', 'github', 'review', 'e2', 'R', 'github:pr1', '{"state":"APPROVED"}', 2, 1)`,
  );
  return db;
}

async function outcome(
  db: Database,
  kind: ClientKind,
): Promise<{ ok: unknown } | { err: string; code: number | undefined }> {
  try {
    const out = await dispatchItemsRpc("items.reviews", { id: "github:pr1" }, { db }, { kind });
    return { ok: out.kind === "hit" ? out.value : "miss" };
  } catch (e) {
    return {
      err: e instanceof Error ? e.message : String(e),
      code: e instanceof ItemsRpcError ? e.rpcCode : undefined,
    };
  }
}

describe("I63 items.reviews", () => {
  test("editor, cli and ui are served items.reviews; mcp and unknown are refused before any query", async () => {
    for (const kind of ["editor", "cli", "ui"] as const) {
      const r = await outcome(seeded(), kind);
      expect("ok" in r && (r.ok as { found: boolean }).found).toBe(true);
    }
    for (const kind of ["mcp", "unknown"] as const) {
      // The side effect: the database is never read, not so much as a prepare.
      const db = seeded();
      const query = spyOn(db, "query");
      const prepare = spyOn(db, "prepare");
      const r = await outcome(db, kind);
      expect("err" in r && r.err).toMatch(/ERR_ITEMS_REVIEWS_FORBIDDEN_CLIENT/);
      expect("code" in r && r.code).toBe(-32000);
      expect(query).toHaveBeenCalledTimes(0);
      expect(prepare).toHaveBeenCalledTimes(0);
    }
  });

  test("a refused kind is refused before the params are validated", async () => {
    const db = seeded();
    await expect(dispatchItemsRpc("items.reviews", {}, { db }, { kind: "mcp" })).rejects.toThrow(
      /ERR_ITEMS_REVIEWS_FORBIDDEN_CLIENT/,
    );
  });
});
