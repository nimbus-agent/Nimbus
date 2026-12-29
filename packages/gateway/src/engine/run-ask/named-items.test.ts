/**
 * A question that names a ticket by its key gets that ticket. Found while comparing local models: "Who works on
 * SHOP-20?" gave the model only the pull request that mentions SHOP-20, and it answered with the reviewer's name.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { ensureFullSqlite } from "../../platform/sqlite-runtime.ts";
import { buildLocalIndexedContextForTest } from "../run-ask.ts";
import { namedItems } from "./named-items.ts";

ensureFullSqlite();

const NOW = Date.UTC(2026, 11, 20);
const ITEMS = [
  ["jira", "issue", "SHOP-20", "Payment webhook is retried twice"],
  ["jira", "issue", "SHOP-201", "Another ticket"],
  ["linear", "issue", "OPS-7", "Rotate the certificates"],
  ["github", "pr", "acme/shop#91", "Send the payment webhook only once, for SHOP-20"],
  ["github", "issue", "acme/shop#issue-88", "Slow search page"],
  ["gitlab", "pr", "group/sub/app!7", "Bump the runner"],
  ["bitbucket", "pr", "acme/shop#91", "A pull request with the same number"],
] as const;

function seeded(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  for (const [service, type, externalId, title] of ITEMS) {
    upsertIndexedItem(db, {
      service,
      type,
      externalId,
      title,
      bodyPreview: "",
      modifiedAt: NOW,
      syncedAt: NOW,
      metadata: {},
    });
  }
  return db;
}

function idsFor(question: string, services?: readonly string[]): string[] {
  const db = seeded();
  try {
    return namedItems(db, question, services).map((n) => n.item.sourceId);
  } finally {
    db.close();
  }
}

describe("namedItems", () => {
  test.each([
    ["Who works on SHOP-20?", ["jira:SHOP-20"]],
    ["who works on shop-20", ["jira:SHOP-20"]],
    ["who works on SHOP\u201120", ["jira:SHOP-20"]],
    ['what does "SHOP-20" say', ["jira:SHOP-20"]],
    ["read https://acme.example/browse/SHOP-20", ["jira:SHOP-20"]],
    ["compare OPS-7 with SHOP-20, and SHOP-20 again", ["linear:OPS-7", "jira:SHOP-20"]],
    ["is acme/shop#91 merged?", ["github:acme/shop#91", "bitbucket:acme/shop#91"]],
    ["why is acme/shop#88 slow", ["github:acme/shop#issue-88"]],
    ["who reviews group/sub/app!7", ["gitlab:group/sub/app!7"]],
  ])("%s", (question, ids) => {
    expect(idsFor(question)).toEqual(ids);
  });

  test.each([
    "Who works on SHOP-2?",
    "SHOP-20-beta and MYSHOP-20",
    "what happened on 2026-12-20 with covid-19",
    "what is in acme/shop?",
  ])("names nothing that is indexed: %s", (question) => {
    expect(idsFor(question)).toEqual([]);
  });

  test("keeps to the sources the question is limited to", () => {
    expect(idsFor("is acme/shop#91 merged?", ["bitbucket"])).toEqual(["bitbucket:acme/shop#91"]);
    expect(idsFor("SHOP-20", [])).toEqual([]);
  });

  test("a long list of keys is read up to eight", () => {
    const keys = Array.from({ length: 8 }, (_, i) => `NONE-${String(i)}`);
    expect(idsFor([...keys.slice(1), "SHOP-20"].join(" "))).toEqual(["jira:SHOP-20"]);
    expect(idsFor([...keys, "SHOP-20"].join(" "))).toEqual([]);
  });
});

describe("the context of a question that names a ticket", () => {
  test("holds the ticket first, and what mentions it after", async () => {
    const db = seeded();
    const out = await buildLocalIndexedContextForTest(new LocalIndex(db), "Who works on SHOP-20?");
    db.close();
    expect(out?.given.map((i) => `${i.service}:${i.externalId}`).slice(0, 2)).toEqual([
      "jira:SHOP-20",
      "github:acme/shop#91",
    ]);
    expect(out?.explain.pool.find((c) => c.sourceId === "jira:SHOP-20")?.pass).toEqual({
      kind: "quoted",
      query: "SHOP-20",
    });
  });
});
