/**
 * Runs every reader that takes a list of trackers over a seeded index, and compares the plain data
 * with what each returned when it still named the trackers itself.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, setSystemTime, test } from "bun:test";
import { buildMorningBriefing } from "../agents/_lib/briefing-build.ts";
import { selectTickets } from "../agents/_lib/briefing-queries.ts";
import { SECTION_SERVICES } from "../agents/_lib/briefing-sources.ts";
import { renderPremortem } from "../agents/_lib/render/premortem.ts";
import { type PremortemContext, runPremortem } from "../agents/premortem.ts";
import { buildStandupBrief } from "../agents/standup.ts";
import {
  githubPrMetadata,
  makeDb,
  seedChildWithPr,
} from "../agents/testing/premortem.test-helpers.ts";
import { dayRange } from "../briefing/briefing-day.ts";
import { createBriefingStore } from "../briefing/briefing-store.ts";
import { scanDeadlines } from "../briefing/deadline-scan.ts";
import { AGENT_CATALOG } from "../catalog/agent-catalog.ts";
import { dbRun } from "../db/write.ts";
import { PROSE_HEAVY_TYPES } from "../embedding/routing.ts";
import { upsertGraphEntity, upsertGraphRelation } from "../graph/relationship-graph.ts";
import { ITEM_HISTORY_SPECS } from "../index/item-history-keys.ts";
import { itemPrimaryKey } from "../index/item-key.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { readDue } from "../index/oncall-handoff-query/deploys-and-due.ts";
import { isWorkSnapshotService, WORK_SNAPSHOT_SERVICES } from "../index/work-snapshot-store.ts";
import { REBODY_META_TARGETS } from "../ipc/index-rebody-rpc/eligibility.ts";
import { discoverClosedEpics } from "../premortem/theme-discover.ts";
import { seedJiraViaSync, seedLinearViaSync } from "../premortem/tracker-writers.test-helpers.ts";
import {
  builtinSourceEntries,
  sourceTypesFor,
  sourceTypesOfKind,
} from "../sources/source-kinds.ts";
import { seedItem, setSnapshot } from "../testing/briefing-fixtures.ts";
import before from "./__fixtures__/readers-before.json" with { type: "json" };

const NOW = Date.UTC(2026, 10, 12, 9);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ZONES = ["UTC", "America/Los_Angeles", "Asia/Tokyo"] as const;

type Seed = {
  readonly id: string;
  readonly due?: number;
  readonly state: string;
};

/** Due yesterday, today, tomorrow, next month, never; open and closed. */
function seeds(prefix: string, open: string, closed: string): Seed[] {
  const today = Date.UTC(2026, 10, 12);
  return [
    { id: `${prefix}-overdue`, due: today - 2 * DAY, state: open },
    { id: `${prefix}-today`, due: today, state: open },
    { id: `${prefix}-tomorrow`, due: today + DAY, state: open },
    { id: `${prefix}-later`, due: today + 30 * DAY, state: open },
    { id: `${prefix}-nodue`, state: open },
    { id: `${prefix}-closed`, due: today - 2 * DAY, state: closed },
  ];
}

function seedDue(db: Database): void {
  const rows = {
    jira: seeds("J", "in_progress", "done"),
    linear: seeds("L", "unknown", "canceled"),
    github: seeds("G", "open", "closed"),
  };
  // A GitHub milestone is an instant: one later than now on the same day.
  rows.github.push({ id: "G-instant", due: NOW + 2 * HOUR, state: "open" });
  for (const [service, list] of Object.entries(rows)) {
    for (const s of list) {
      seedItem(db, {
        service: service as "jira",
        type: "issue",
        externalId: s.id,
        title: `title ${s.id}`,
        url: `https://example.test/${s.id}`,
        modifiedAt: NOW - 30 * HOUR,
        metadata: {
          ...(service === "github" ? { state: s.state } : { status_category: s.state }),
          ...(s.due === undefined ? {} : { due_at_ms: s.due }),
        },
      });
    }
    setSnapshot(
      db,
      service,
      "assigned",
      list.map((s) => s.id),
      NOW - HOUR,
    );
  }
  dbRun(db, "UPDATE item SET metadata = 'not json' WHERE external_id = ?", ["J-later"]);
}

function briefingOf(db: Database): unknown {
  return buildMorningBriefing({
    db,
    nowMs: NOW,
    tz: "America/Los_Angeles",
    gatewayZone: "UTC",
    sections: ["tickets"],
    selfPersonId: "me",
    serviceConfigs: [],
    staleAfterDays: 30,
  });
}

function snapshotErrors(): unknown {
  return ["jira", "linear", "github", "gitlab", "monday"].map((s) => [s, isWorkSnapshotService(s)]);
}

/** `dueKind` came with the shared list: it is what `dueLabel` reads, and no brief shows it. */
function ticketsOf(db: Database, tz: string): unknown {
  const r = selectTickets(db, tz, dayRange(NOW, tz), NOW);
  const shown = (list: typeof r.today) => list.map(({ dueKind: _, ...entry }) => entry);
  return { ...r, overdue: shown(r.overdue), today: shown(r.today) };
}

async function captureDue(): Promise<Record<string, unknown>> {
  const db = makeDb();
  try {
    const notConnected = briefingOf(db);
    seedDue(db);
    for (const id of ["jira", "github"]) {
      dbRun(db, "INSERT INTO sync_state (connector_id, last_sync_at) VALUES (?, ?)", [
        id,
        NOW - HOUR,
      ]);
    }
    const tickets = ZONES.map((tz) => [tz, ticketsOf(db, tz)]);
    const handoff = ZONES.map((tz) => [
      tz,
      readDue(db, { fromMs: NOW - DAY, toMs: NOW, basis: "default", reason: "r" } as never, tz),
    ]);
    const deadlines: unknown[] = [];
    for (const tz of ZONES) {
      dbRun(db, "DELETE FROM deadline_notice");
      const result = await scanDeadlines({
        db,
        store: createBriefingStore(db),
        nowMs: NOW,
        tz,
        cfg: { leadHours: 48, quietHours: 24 },
        toast: () => Promise.resolve("delivered" as const),
      });
      const noticed = db
        .query("SELECT item_id, due_at_ms FROM deadline_notice ORDER BY item_id")
        .all();
      deadlines.push([tz, result, noticed]);
    }
    return { notConnected, briefing: briefingOf(db), tickets, handoff, deadlines };
  } finally {
    db.close();
  }
}

/** A merged pull request that resolves an indexed issue, so the issue's project has a service. */
function linkPr(db: Database, issueItemId: string, repo: string): void {
  const externalId = `pr:${issueItemId}`;
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId,
    title: externalId,
    metadata: githubPrMetadata(repo, NOW - 40 * DAY, NOW - 30 * DAY),
    modifiedAt: NOW - 30 * DAY,
    syncedAt: NOW - 30 * DAY,
  });
  const prItemId = itemPrimaryKey("github", externalId);
  const issue = upsertGraphEntity(db, {
    type: "issue",
    externalId: issueItemId,
    label: issueItemId,
    service: "linear",
    metadata: null,
  });
  const pr = upsertGraphEntity(db, {
    type: "pr",
    externalId: prItemId,
    label: prItemId,
    service: "github",
    metadata: { repo },
  });
  upsertGraphRelation(db, pr, issue, "resolves", NOW - 30 * DAY);
}

/** A brief without what differs on every run, plus its rendered text. */
async function premortemOf(
  ctx: PremortemContext,
  epicRef: string,
  services?: string[],
): Promise<unknown> {
  const brief = await runPremortem(
    { epicRef, ...(services === undefined ? {} : { serviceOverrides: services }) },
    ctx,
  );
  const stable = { ...brief, latencyMs: 0 };
  const text = renderPremortem(stable);
  // Watcher ids are random.
  return { brief: { ...stable, watchers: stable.watchers.length }, text: stripIds(text) };
}

function stripIds(text: string): string {
  return text.replaceAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>");
}

async function errorOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "";
  } catch (e) {
    return (e as Error).message;
  }
}

async function capturePremortem(): Promise<Record<string, unknown>> {
  const db = makeDb();
  setSystemTime(new Date(NOW));
  try {
    await seedJiraViaSync(db, {
      epics: [{ key: "PROJ-1" }, { key: "PROJ-2" }, { key: "PROJ-3", category: "new" }],
      children: [{ key: "PROJ-10", parentKey: "PROJ-3" }],
    });
    await seedLinearViaSync(db, {
      projects: [
        { id: "proj-a", name: "Payments", slugId: "aaa111" },
        { id: "proj-b", name: "Search", slugId: "bbb222" },
      ],
      issues: [{ identifier: "ENG-1", projectId: "proj-b" }],
    });
    for (const [epicKey, childSuffix] of [
      ["PROJ-1", "c1"],
      ["PROJ-2", "c1"],
    ] as const) {
      seedChildWithPr(db, {
        epicKey,
        childSuffix,
        service: "acme/billing-api",
        openedAtMs: NOW - 40 * DAY,
        mergedAtMs: NOW - 30 * DAY,
      });
    }
    linkPr(db, "linear:ENG-1", "acme/search-api");
    // The theme pass has run past every row, so closed projects may not have been mined.
    dbRun(
      db,
      `INSERT INTO premortem_pass_state (id, arrival_seq, last_pass_at)
       VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET arrival_seq = excluded.arrival_seq,
         last_pass_at = excluded.last_pass_at`,
      [NOW, NOW],
    );
    const ctx: PremortemContext = { db, notify: () => {}, sessionId: "s1" };
    return {
      jiraCohort: await premortemOf(ctx, "PROJ-1"),
      jiraNoPrs: await premortemOf(ctx, "jira:PROJ-3"),
      jiraNoCohort: await premortemOf(ctx, "PROJ-3", ["acme/nothing"]),
      linearNoChildren: await premortemOf(ctx, "linear:aaa111"),
      linearNoPrs: await premortemOf(ctx, "linear:bbb222"),
      linearNoCohort: await premortemOf(ctx, "linear:bbb222", ["acme/nothing"]),
      linearCohort: await premortemOf(ctx, "linear:aaa111", ["acme/search-api"]),
      closedEpics: discoverClosedEpics(db, {
        after: 0,
        upTo: Number.MAX_SAFE_INTEGER,
        batchSize: 50,
      }),
      foreign: await premortemOf(ctx, "asana:123"),
      missingJira: await errorOf(() => runPremortem({ epicRef: "NOPE-1" }, ctx)),
      notAnEpic: await errorOf(() => runPremortem({ epicRef: "PROJ-10" }, ctx)),
      missingLinear: await errorOf(() => runPremortem({ epicRef: "linear:nope" }, ctx)),
    };
  } finally {
    setSystemTime();
    db.close();
  }
}

function captureStandupGaps(): unknown {
  const db = makeDb();
  try {
    return buildStandupBrief({
      db,
      nowMs: NOW,
      lookbackMs: DAY,
      identity: { personId: "me", source: "config", displayName: "Me", personRowExists: true },
      startedAtMs: 0,
    } as never).gaps;
  } finally {
    db.close();
  }
}

function sorted<T>(entries: Iterable<T>, key: (v: T) => string): T[] {
  return [...entries].sort((a, b) => key(a).localeCompare(key(b)));
}

function captureTables(): Record<string, unknown> {
  return {
    ticketSources: SECTION_SERVICES.tickets,
    snapshotServices: WORK_SNAPSHOT_SERVICES,
    snapshotAccepts: snapshotErrors(),
    rebodyTargets: REBODY_META_TARGETS,
    sourceEntries: builtinSourceEntries(),
    decisionTypes: sourceTypesFor("decisions"),
    glossaryTypes: sourceTypesFor("glossary"),
    ticketTypes: sourceTypesOfKind("ticket"),
    // Order does not matter for these two: one is a set, the other a lookup.
    proseHeavy: sorted(PROSE_HEAVY_TYPES, (t) => t),
    itemHistory: sorted(ITEM_HISTORY_SPECS, ([id]) => id),
    premortemCatalog: AGENT_CATALOG["agents.premortem"],
    standupGaps: captureStandupGaps(),
  };
}

/** Everything, round-tripped through JSON so it compares with the recorded file. */
async function captureReaders(): Promise<unknown> {
  return JSON.parse(
    JSON.stringify({
      tables: captureTables(),
      due: await captureDue(),
      premortem: await capturePremortem(),
    }),
  ) as unknown;
}

/**
 * `readers-before.json` was written by the readers when each still named the trackers itself;
 * monday.com and Azure DevOps came with their trackers, and are the only things they add. The one change to
 * another tracker's output is the pre-mortem note on closed epics not mined for themes, now said
 * for Jira too (`jiraCohort`). The `alert` rows of the monitoring tools in the history table are no trackers; they came later.
 */
describe("every reader's output is unchanged by the shared tracker list", () => {
  test("over a seeded index", async () => {
    const now = (await captureReaders()) as Record<string, Record<string, unknown>>;
    const then = before as unknown as Record<string, Record<string, unknown>>;
    for (const group of Object.keys(then)) {
      for (const name of Object.keys(then[group] ?? {})) {
        expect([name, now[group]?.[name]]).toEqual([name, then[group]?.[name]]);
      }
    }
    expect(now).toEqual(then);
  });
});
