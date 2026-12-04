import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import { itemPrimaryKey, upsertIndexedItem } from "../../index/item-store.ts";
import { createSeededTokenVault } from "../test-token-vault.ts";
import { tryItemsDataGet } from "./data-reads.ts";
import type { ReadOnlyHttpServerOptions } from "./options.ts";

const DATA = "data-token-0123456789abcdef0123456789abcdef0123";
const NOW = 1_800_000_000_000;

const OPTS: ReadOnlyHttpServerOptions = {
  clipsVault: createSeededTokenVault(JSON.stringify({ data: { token: DATA, scopes: ["data"] } })),
};

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function seeded(): { db: Database; ids: string[] } {
  const db = createMemoryIndexDb();
  dbs.push(db);
  const rows: Array<[string, string]> = [
    ["github", "a"],
    ["github", "d"],
    ["gitlab", "b"],
    ["gitlab", "c"],
  ];
  const ids = rows.map(([service, externalId]) => {
    upsertIndexedItem(db, {
      service,
      type: "issue",
      externalId,
      title: `Item ${externalId}`,
      modifiedAt: NOW,
      syncedAt: NOW,
    });
    return itemPrimaryKey(service, externalId);
  });
  return { db, ids };
}

async function read(db: Database, query: string, token = DATA): Promise<Response> {
  const url = new URL(`http://127.0.0.1/v1/items${query}`);
  const req = new Request(url.href, { headers: { authorization: `Bearer ${token}` } });
  const res = await tryItemsDataGet(req, url, db, OPTS);
  if (res === null) throw new Error("route not handled");
  return res;
}

async function idsOf(res: Response): Promise<string[]> {
  const body = (await res.json()) as { data: Array<{ id: string }> };
  return body.data.map((r) => r.id);
}

const desc = (a: string, b: string): number => (a < b ? 1 : a > b ? -1 : 0);

describe("GET /v1/items tie order", () => {
  test("GET /v1/items orders rows tied on modified_at by id DESC", async () => {
    const { db, ids } = seeded();
    const want = ids.toSorted(desc);
    expect(await idsOf(await read(db, ""))).toEqual(want);
    expect(await idsOf(await read(db, "?limit=2"))).toEqual(want.slice(0, 2));
    const github = ids.filter((i) => i.startsWith("github")).toSorted(desc);
    expect(await idsOf(await read(db, "?service=github"))).toEqual(github);
  });

  test("a missing token still answers 401", async () => {
    const { db } = seeded();
    const url = new URL("http://127.0.0.1/v1/items");
    const res = await tryItemsDataGet(new Request(url.href), url, db, OPTS);
    expect(res?.status).toBe(401);
  });
});
