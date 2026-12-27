import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { dbRun } from "../db/write.ts";
import { itemPrimaryKey } from "../index/item-key.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { discoverClosedEpics } from "../premortem/theme-discover.ts";
import { renderPremortem } from "./_lib/render/premortem.ts";
import { type PremortemContext, runPremortem } from "./premortem.ts";
import { githubPrMetadata, makeDb } from "./testing/premortem.test-helpers.ts";

const DAY = 86_400_000;
const NOW = Date.now();
const address = (id: string): string => `https://acme.monday.com/boards/1/pulses/${id}`;

function seedItem(db: Database, id: string, extra: Record<string, unknown> = {}): void {
  upsertIndexedItem(db, {
    service: "monday",
    type: "issue",
    externalId: id,
    title: `Item ${id}`,
    url: address(id),
    modifiedAt: NOW - 30 * DAY,
    syncedAt: NOW - 30 * DAY,
    metadata: {
      status_category: "done",
      created_at_ms: NOW - 60 * DAY,
      resolved_at_ms: NOW - 30 * DAY,
      ...extra,
    },
  });
}

/** A merged pull request that names the item's address: the real link, not a planted edge. */
function seedPr(db: Database, n: number, itemId: string): void {
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId: `acme/api#${String(n)}`,
    title: `change ${String(n)}`,
    bodyPreview: `For ${address(itemId)}`,
    metadata: githubPrMetadata("acme/api", NOW - 40 * DAY, NOW - 30 * DAY),
    modifiedAt: NOW - 30 * DAY,
    syncedAt: NOW - 30 * DAY,
  });
}

/** Parents 1 and 2, each with a subitem that a pull request names; 9 has no subitem. */
function seeded(): { db: Database; ctx: PremortemContext } {
  const db = makeDb();
  seedItem(db, "1");
  seedItem(db, "2");
  seedItem(db, "9");
  seedItem(db, "11", { parent_key: "1" });
  seedItem(db, "21", { parent_key: "2" });
  seedPr(db, 1, "11");
  seedPr(db, 2, "21");
  return { db, ctx: { db, notify: () => {}, sessionId: "s" } };
}

describe("pre-mortem on a monday.com item with subitems", () => {
  test("compares it with other such items, through its subitems' pull requests", async () => {
    const { ctx } = seeded();
    const brief = await runPremortem({ epicRef: "monday:1" }, ctx);
    expect(brief.epic).toEqual({
      itemId: itemPrimaryKey("monday", "1"),
      key: "monday:1",
      title: "Item 1",
      tracker: "monday",
    });
    expect(brief.services).toEqual(["acme/api"]);
    expect(brief.cohort.members.map((m) => [m.key, m.childCount])).toEqual([["monday:2", 1]]);
    const text = renderPremortem(brief);
    expect(text).toContain("## Comparable parent items (1)");
    expect(text).toContain("only the latest five comments of a monday.com item are indexed");
    expect(text).not.toContain("no connector indexes ticket comments");
    expect(text).toContain("A team that does not put the address in its pull requests");
  });

  test("an item without subitems, and one not indexed, are refused", async () => {
    const { ctx } = seeded();
    await expect(runPremortem({ epicRef: "monday:9" }, ctx)).rejects.toThrow(
      "no indexed subitem names it as its parent",
    );
    await expect(runPremortem({ epicRef: "monday:404" }, ctx)).rejects.toThrow(
      "was not found in the local monday.com index",
    );
  });

  test("a row with unreadable metadata stops nothing", async () => {
    const { db, ctx } = seeded();
    dbRun(db, "UPDATE item SET metadata = 'not json' WHERE external_id = '9'");
    expect((await runPremortem({ epicRef: "monday:1" }, ctx)).cohort.members).toHaveLength(1);
  });

  test("the theme pass reads closed parents only", () => {
    const { db } = seeded();
    const found = discoverClosedEpics(db, { watermarkMs: 0, watermarkId: "", batchSize: 50 });
    expect(found.map((e) => e.epicKey)).toEqual(["1", "2"]);
  });

  test("says which closed parents the theme pass may have passed by", async () => {
    const { db, ctx } = seeded();
    dbRun(
      db,
      `INSERT INTO premortem_pass_state (id, watermark_ms, watermark_id, last_pass_at)
       VALUES (1, ?, 'zzz', ?)
       ON CONFLICT (id) DO UPDATE SET watermark_ms = excluded.watermark_ms,
         watermark_id = excluded.watermark_id, last_pass_at = excluded.last_pass_at`,
      [NOW, NOW],
    );
    const brief = await runPremortem({ epicRef: "monday:1" }, ctx);
    expect(brief.gaps.map((g) => g.detail).join("\n")).toContain(
      "closed monday.com parent item(s) may not have been mined for themes",
    );
  });
});
