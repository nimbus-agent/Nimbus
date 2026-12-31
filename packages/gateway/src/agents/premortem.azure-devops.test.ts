import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { freshProjectBuilds } from "../connectors/azure-devops/build-cursor.ts";
import { encodeCursor, freshCursor } from "../connectors/azure-devops/cursor.ts";
import { upsertTicket } from "../connectors/azure-devops/item-row.ts";
import { freshProjectPrs, freshPrs } from "../connectors/azure-devops/pr-cursor.ts";
import { dbRun } from "../db/write.ts";
import { itemPrimaryKey } from "../index/item-key.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { childCountsFor } from "../premortem/cohort.ts";
import { discoverClosedEpics } from "../premortem/theme-discover.ts";
import { setSchedulerCursor, upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import type { SyncContext } from "../sync/types.ts";
import { markSynced } from "../testing/briefing-fixtures.ts";
import { AZURE_DEVOPS_TRACKER } from "../trackers/epics.ts";
import { renderPremortem } from "./_lib/render/premortem.ts";
import { runPremortem } from "./premortem.ts";
import { githubPrMetadata, makeDb } from "./testing/premortem.test-helpers.ts";

const DAY = 86_400_000;
const NOW = Date.now();
const iso = (daysAgo: number): string => new Date(NOW - daysAgo * DAY).toISOString();

/** A closed ticket, written by the connector's own mapper. */
function seedTicket(db: Database, id: number, type: string, parent?: number): void {
  const ctx = {
    upsertItem: (row: Parameters<typeof upsertIndexedItem>[1]) => upsertIndexedItem(db, row),
    resolvePerson: () => null,
  } as unknown as SyncContext;
  const fields = {
    "System.WorkItemType": type,
    "System.Title": `${type} ${String(id)}`,
    "System.State": "Closed",
    "System.CreatedDate": iso(60),
    "System.ChangedDate": iso(30),
    "Microsoft.VSTS.Common.ClosedDate": iso(30),
    ...(parent === undefined ? {} : { "System.Parent": parent }),
  };
  upsertTicket(
    ctx,
    { id, fields },
    {
      org: "acme",
      project: { id: "p-1", name: "Payments" },
      types: { hidden: new Set(), category: () => "Completed", closedStates: [] },
      now: NOW - 30 * DAY,
    },
  );
}

function seedPr(db: Database, n: number, ticket: number): void {
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId: `acme/api#${String(n)}`,
    title: `change ${String(n)}`,
    bodyPreview: `Fixes AB#${String(ticket)}`,
    metadata: githubPrMetadata("acme/api", NOW - 40 * DAY, NOW - 30 * DAY),
    modifiedAt: NOW - 30 * DAY,
    syncedAt: NOW - 30 * DAY,
  });
}

/** Epics 1 and 2: a feature and a story below it. Epic 3 stands below epic 1 with a story of its own. */
function seeded(): Database {
  const db = makeDb();
  seedTicket(db, 1, "Epic");
  seedTicket(db, 11, "Feature", 1);
  seedTicket(db, 111, "User Story", 11);
  seedTicket(db, 1111, "Task", 111);
  seedTicket(db, 2, "Epic");
  seedTicket(db, 21, "Feature", 2);
  seedTicket(db, 211, "User Story", 21);
  seedTicket(db, 3, "Epic", 1);
  seedTicket(db, 31, "User Story", 3);
  seedPr(db, 1, 111);
  seedPr(db, 2, 211);
  return db;
}
const childrenOf = (db: Database, epic: number): string[] =>
  (
    db
      .query(
        `SELECT child.external_id AS id FROM item epic JOIN item child
             ON json_valid(child.metadata) AND ${AZURE_DEVOPS_TRACKER.childOfSql("child", "epic")}
            AND child.service = epic.service AND child.id <> epic.id
          WHERE epic.external_id = ? ORDER BY child.rowid`,
      )
      .all(String(epic)) as { id: string }[]
  ).map((r) => r.id);

describe("an Azure DevOps epic", () => {
  test("has its children and what stands below them, and nothing of an epic below it", () => {
    const db = seeded();
    expect(childrenOf(db, 1)).toEqual(["11", "111", "3"]);
    expect(childrenOf(db, 2)).toEqual(["21", "211"]);
    expect(childrenOf(db, 3)).toEqual(["31"]);
    const id = itemPrimaryKey("azure_devops", "2");
    expect(childCountsFor(db, [id]).get(id)).toBe(2);
  });

  test("a middle ticket with unreadable metadata only loses its own children", () => {
    const db = seeded();
    dbRun(db, "UPDATE item SET metadata = 'not json' WHERE external_id = '11'");
    expect(childrenOf(db, 1)).toEqual(["3"]);
    expect(childrenOf(db, 2)).toEqual(["21", "211"]);
  });

  test("the middle ticket is looked up by its key, not searched for", () => {
    const db = seeded();
    const plan = db
      .query(
        `EXPLAIN QUERY PLAN SELECT 1 FROM item epic JOIN item child
             ON json_valid(child.metadata) AND ${AZURE_DEVOPS_TRACKER.childOfSql("child", "epic")}
          WHERE epic.id = 'azure_devops:1'`,
      )
      .all() as { detail: string }[];
    const mid = plan.find((p) => /\bmid\b/.test(p.detail));
    expect(mid?.detail).toMatch(/^SEARCH mid USING .*\(id=\?\)$/);
  });
});

describe("pre-mortem on an Azure DevOps epic", () => {
  const ctxOf = (db: Database) => ({ db, notify: () => {}, sessionId: "s" });

  test("says when the index may lack tickets, and says it of no other tracker's epic", async () => {
    const db = seeded();
    markSynced(db, "azure_devops", NOW);
    const text = "it is not known which projects were read";
    const brief = await runPremortem({ epicRef: "AB#1" }, ctxOf(db));
    expect(brief.gaps.filter((g) => g.detail.includes(text))).toHaveLength(1);
    const other = await runPremortem({ epicRef: "https://example.com/x" }, ctxOf(db));
    expect(other.gaps.filter((g) => g.detail.includes(text))).toEqual([]);
  });

  test("says that pull requests are not read: the services come from them", async () => {
    const db = seeded();
    markSynced(db, "azure_devops", NOW);
    upsertSchedulerRegistration(db, "azure_devops", 900_000, NOW, false);
    const read = { id: "p-1", name: "Payments", done: true, readAt: NOW };
    const state = {
      ...freshCursor("me@acme", 0),
      projects: [{ ...read, prs: freshProjectPrs(), builds: freshProjectBuilds() }],
      prs: { ...freshPrs(null), refused: true },
    };
    setSchedulerCursor(db, "azure_devops", encodeCursor(state));
    const brief = await runPremortem({ epicRef: "AB#1" }, ctxOf(db));
    expect(brief.gaps.map((g) => g.detail)).toContain(
      "Azure DevOps: the token lacks Code (Read), so no pull requests are read.",
    );
  });

  test.each([["azure_devops:1"], ["AB#1"], ["ab#1"]])(
    "%s: compares it through its stories",
    async (ref) => {
      const brief = await runPremortem({ epicRef: ref }, ctxOf(seeded()));
      expect(brief.epic).toEqual({
        itemId: "azure_devops:1",
        key: "AB#1",
        title: "#1 Epic 1",
        tracker: "azure_devops",
      });
      expect(brief.services).toEqual(["acme/api"]);
      expect(brief.cohort.members.map((m) => [m.key, m.childCount])).toEqual([["AB#2", 2]]);
      const text = renderPremortem(brief);
      expect(text).toContain("## Comparable epics (1)");
      expect(text).toContain("Azure DevOps ticket comments are not indexed");
    },
  );

  test("a ticket of another type, and one not indexed, are refused", async () => {
    const ctx = ctxOf(seeded());
    await expect(runPremortem({ epicRef: "AB#11" }, ctx)).rejects.toThrow(
      "is indexed with type `Feature`, not the literal Azure DevOps type `Epic`",
    );
    await expect(runPremortem({ epicRef: "AB#404" }, ctx)).rejects.toThrow(
      "was not found in the local Azure DevOps index",
    );
  });

  test("the theme pass reads the closed epics only", () => {
    const found = discoverClosedEpics(seeded(), {
      after: 0,
      upTo: Number.MAX_SAFE_INTEGER,
      batchSize: 50,
    });
    expect(found.map((e) => e.epicKey)).toEqual(["1", "2", "3"]);
  });
});
