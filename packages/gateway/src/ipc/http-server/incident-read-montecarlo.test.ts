import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import { mapMonteCarloIncidentToItem } from "../../connectors/monte-carlo-dq-mapping.ts";
import { buildRecord } from "../../incident/__fixtures__/record-builder.ts";
import { upsertIncidentRecord } from "../../incident/incident-store.ts";
import { itemPrimaryKey, upsertIndexedItem } from "../../index/item-store.ts";
import { createSeededTokenVault } from "../test-token-vault.ts";
import { handleIncidentRead } from "./incident-read.ts";
import type { ReadOnlyHttpServerOptions } from "./options.ts";

// A Monte Carlo incident page resolves to its incident record through the item the real mapper writes:
// the page URL is the item's `url`/`canonicalUrl`, so `upsertIndexedItem` derives its `resolve_key`.

const INCIDENTS = "incidents-token-0123456789abcdef0123456789abcdef";
const UUID = "f83867b6-8f25-428b-807c-08518f63384c";
const PAGE = `https://getmontecarlo.com/alerts/${UUID}`;
const NOW = 1_800_000_000_000;

const OPTS: ReadOnlyHttpServerOptions = {
  clipsVault: createSeededTokenVault(
    JSON.stringify({ incidents: { token: INCIDENTS, scopes: ["incidents"] } }),
  ),
};

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function freshDb(): Database {
  const d = createMemoryIndexDb();
  dbs.push(d);
  return d;
}

function rawIncident(incidentId: string): Record<string, unknown> {
  return { incidentId, status: "open", severity: "SEV_1" };
}

/** Upserts the incident through the real mapper; returns its item id. */
function syncIncident(d: Database, incidentId: string): string {
  const row = mapMonteCarloIncidentToItem(rawIncident(incidentId), { syncedAt: NOW });
  if (row === null) throw new Error("the mapper skipped the fixture incident");
  upsertIndexedItem(d, row);
  return itemPrimaryKey(row.service, row.externalId);
}

function storeRecord(d: Database, itemId: string): void {
  const record = buildRecord({ itemId, service: "montecarlo", type: "data_quality_test" });
  upsertIncidentRecord(d, {
    record,
    markdown: "md",
    recordSha256: "h1",
    citedServices: [record.trigger.service],
    nowMs: NOW,
  });
}

async function read(d: Database, page: string): Promise<Response> {
  const url = new URL(`http://127.0.0.1/v1/incidents?url=${encodeURIComponent(page)}`);
  const req = new Request(url.href, { headers: { authorization: `Bearer ${INCIDENTS}` } });
  return handleIncidentRead(req, url, d, OPTS);
}

function resolveKeyOf(d: Database, itemId: string): string | null {
  const row = d.query("SELECT resolve_key FROM item WHERE id = ?").get(itemId) as {
    resolve_key: string | null;
  } | null;
  return row?.resolve_key ?? null;
}

describe("GET /v1/incidents?url= on a Monte Carlo incident page", () => {
  test.each([
    ["the page itself", PAGE],
    ["the webhook's tracking query", `${PAGE}?utm_source=webhook`],
    ["an event query (rung 2)", `${PAGE}?event=0c8e06aa-a44b-4f2d-8a37-5ed3f394431d`],
    ["a trailing sub-path (rung 3)", `${PAGE}/details`],
  ])("resolves %s to the incident's record", async (_label, page) => {
    const d = freshDb();
    const id = syncIncident(d, UUID);
    storeRecord(d, id);
    const res = await read(d, page);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { record: { trigger: { itemId: string } } };
    expect(body.record.trigger.itemId).toBe(id);
  });

  test("a row stored before this change gains its key on the next sync and then resolves", async () => {
    const d = freshDb();
    const fresh = mapMonteCarloIncidentToItem(rawIncident(UUID), { syncedAt: NOW });
    if (fresh === null) throw new Error("the mapper skipped the fixture incident");
    // The pre-change mapper's shape: same row, no URL.
    upsertIndexedItem(d, { ...fresh, url: null, canonicalUrl: null });
    const id = itemPrimaryKey(fresh.service, fresh.externalId);
    storeRecord(d, id);
    expect(resolveKeyOf(d, id)).toBeNull();
    const before = await read(d, PAGE);
    expect(before.status).toBe(404);
    expect(((await before.json()) as { reason: string }).reason).toBe("not_indexed");

    const historyRows = (): number =>
      (d.query("SELECT COUNT(*) AS n FROM item_history WHERE item_id = ?").get(id) as { n: number })
        .n;
    const historyBefore = historyRows();

    // The same provider payload again: only the URL differs from the stored row.
    expect(syncIncident(d, UUID)).toBe(id);
    expect(historyRows()).toBe(historyBefore);
    expect(resolveKeyOf(d, id)).toBe(PAGE);
    const row = d.query("SELECT url, canonical_url FROM item WHERE id = ?").get(id) as {
      url: string | null;
      canonical_url: string | null;
    };
    expect(row).toEqual({ url: PAGE, canonical_url: PAGE });
    expect((await read(d, PAGE)).status).toBe(200);
  });

  test("an incident whose id is not a UUID has no key, so no page resolves to it", async () => {
    const d = freshDb();
    const id = syncIncident(d, "42");
    storeRecord(d, id);
    expect(resolveKeyOf(d, id)).toBeNull();
    const res = await read(d, "https://getmontecarlo.com/alerts/42");
    expect(res.status).toBe(404);
    expect(((await res.json()) as { reason: string }).reason).toBe("not_indexed");
  });
});
