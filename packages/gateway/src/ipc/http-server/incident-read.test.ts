import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import { buildRecord } from "../../incident/__fixtures__/record-builder.ts";
import { upsertIncidentRecord } from "../../incident/incident-store.ts";
import { itemPrimaryKey, upsertIndexedItem } from "../../index/item-store.ts";
import { createSeededTokenVault } from "../test-token-vault.ts";
import { tryItemsDataGet } from "./data-reads.ts";
import { handleIncidentRead } from "./incident-read.ts";
import type { ReadOnlyHttpServerOptions } from "./options.ts";

const DATA = "data-token-0123456789abcdef0123456789abcdef0123";
const INCIDENTS = "incidents-token-0123456789abcdef0123456789abcdef";
const PRE = "prereview-token-0123456789abcdef0123456789abcdef";
const ALERT = "https://acme.pagerduty.com/incidents/PD1";
const NOW = 1_800_000_000_000;

const OPTS: ReadOnlyHttpServerOptions = {
  clipsVault: createSeededTokenVault(
    JSON.stringify({
      data: { token: DATA, scopes: ["data"] },
      incidents: { token: INCIDENTS, scopes: ["incidents"] },
      pre: { token: PRE, scopes: ["prereview"] },
    }),
  ),
};

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function item(d: Database, externalId: string, url: string, type = "incident"): string {
  upsertIndexedItem(d, {
    service: "pagerduty",
    type,
    externalId,
    title: `Item ${externalId}`,
    url,
    modifiedAt: NOW,
    syncedAt: NOW,
  });
  return itemPrimaryKey("pagerduty", externalId);
}

function seeded(): Database {
  const d = createMemoryIndexDb();
  dbs.push(d);
  const id = item(d, "PD1", ALERT);
  const record = buildRecord({ itemId: id });
  upsertIncidentRecord(d, {
    record,
    markdown: "md",
    recordSha256: "h1",
    citedServices: [record.trigger.service],
    nowMs: NOW,
  });
  return d;
}

function get(query: string, token = INCIDENTS, method = "GET"): [Request, URL] {
  const url = new URL(`http://127.0.0.1/v1/incidents${query}`);
  return [new Request(url.href, { method, headers: { authorization: `Bearer ${token}` } }), url];
}

async function call(d: Database, query: string, token?: string, method?: string) {
  const [req, url] = get(query, token, method);
  return handleIncidentRead(req, url, d, OPTS);
}

describe("GET /v1/incidents?url=", () => {
  test("serves the record to an incidents-scoped token", async () => {
    const res = await call(seeded(), `?url=${encodeURIComponent(ALERT)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      id: string;
      version: number;
      record: { trigger: { itemId: string } };
      markdown: string;
    };
    expect(body.id).toMatch(/^inc_/);
    expect(body.version).toBe(1);
    expect(body.record.trigger.itemId).toBe(itemPrimaryKey("pagerduty", "PD1"));
    expect(body.markdown).toBe("md");
  });

  test("refuses a token without incidents — data alone no longer reaches it", async () => {
    const pre = await call(seeded(), `?url=${encodeURIComponent(ALERT)}`, PRE);
    expect(pre.status).toBe(403);
    const res = await call(seeded(), `?url=${encodeURIComponent(ALERT)}`, DATA);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ required: "incidents", granted: ["data"] });
  });

  test("missing url is 400", async () => {
    const res = await call(seeded(), "");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_request");
  });

  test("unindexed url is 404 not_indexed", async () => {
    const res = await call(
      seeded(),
      `?url=${encodeURIComponent("https://acme.pagerduty.com/incidents/NOPE")}`,
    );
    expect(res.status).toBe(404);
    expect(((await res.json()) as { reason: string }).reason).toBe("not_indexed");
  });

  test("an indexed item that is not an incident trigger is 404 not_a_trigger", async () => {
    const d = seeded();
    upsertIndexedItem(d, {
      service: "github",
      type: "pr",
      externalId: "acme/app#5",
      title: "A PR",
      url: "https://github.com/acme/app/pull/5",
      modifiedAt: NOW,
      syncedAt: NOW,
    });
    const res = await call(d, `?url=${encodeURIComponent("https://github.com/acme/app/pull/5")}`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { reason: string }).reason).toBe("not_a_trigger");
  });

  test("a trigger with no assembled record is 404 not_assembled", async () => {
    const d = seeded();
    item(d, "PD2", "https://acme.pagerduty.com/incidents/PD2");
    const res = await call(
      d,
      `?url=${encodeURIComponent("https://acme.pagerduty.com/incidents/PD2")}`,
    );
    expect(res.status).toBe(404);
    expect(((await res.json()) as { reason: string }).reason).toBe("not_assembled");
  });

  test("an unreadable stored record is a JSON 500, never a stack trace", async () => {
    const d = seeded();
    d.run("UPDATE incident_record SET record_json = '{not json'");
    const res = await call(d, `?url=${encodeURIComponent(ALERT)}`);
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toBe("record_unreadable");
  });

  test("an ambiguous url is 409 with candidates", async () => {
    const d = seeded();
    item(d, "PD1-dup", ALERT, "incident");
    const res = await call(d, `?url=${encodeURIComponent(ALERT)}`);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; candidates: unknown[] };
    expect(body.error).toBe("ambiguous");
    expect(body.candidates).toHaveLength(2);
  });

  test("an ambiguous url lists only trigger candidates, never a non-trigger item", async () => {
    const d = seeded();
    item(d, "PD1-doc", ALERT, "alert");
    const res = await call(d, `?url=${encodeURIComponent(ALERT)}`);
    expect(res.status).toBe(409);
    const text = await res.text();
    const body = JSON.parse(text) as { candidates: { title: string }[] };
    expect(body.candidates).toHaveLength(1);
    expect(body.candidates[0]?.title).toBe("Item PD1");
    expect(text).not.toContain("Item PD1-doc");
  });

  test("an ambiguous url whose candidates are all non-trigger is 404 not_a_trigger, disclosing nothing", async () => {
    const d = createMemoryIndexDb();
    dbs.push(d);
    item(d, "DOC-a", ALERT, "alert");
    item(d, "DOC-b", ALERT, "alert");
    const res = await call(d, `?url=${encodeURIComponent(ALERT)}`);
    expect(res.status).toBe(404);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ error: "not_found", reason: "not_a_trigger" });
    expect(text).not.toContain("DOC-");
    expect(text).not.toContain(ALERT);
  });

  test("POST is 405 and never reaches the write dispatcher", async () => {
    const res = await call(seeded(), `?url=${encodeURIComponent(ALERT)}`, DATA, "POST");
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
  });

  test("incidents is narrow, not a subset alias — an incidents-only token is refused on a data route", async () => {
    const url = new URL("http://127.0.0.1/v1/items");
    const req = new Request(url.href, { headers: { authorization: `Bearer ${INCIDENTS}` } });
    const res = await tryItemsDataGet(req, url, seeded(), OPTS);
    expect(res?.status).toBe(403);
    expect(await res?.json()).toMatchObject({ required: "data", granted: ["incidents"] });
  });
});
