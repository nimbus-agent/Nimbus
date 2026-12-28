import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { LocalIndex } from "../index/local-index.ts";
import { LINEAR_TRACKER } from "../trackers/epics.ts";
import { upsertPrNamingIssue } from "./linear-project.test-helpers.ts";
import { runPremortemPass } from "./premortem-pass.ts";
import { discoverClosedEpics, mayBeUnminedEpics } from "./theme-discover.ts";
import { seedJiraViaSync, seedLinearViaSync } from "./tracker-writers.test-helpers.ts";

function makeDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

const P1 = "11111111-0000-4000-8000-0000000000a1";
const P2 = "22222222-0000-4000-8000-0000000000a2";
const OPEN = "33333333-0000-4000-8000-0000000000a3";

function setPassState(db: Database, arrivalSeq: number, lastPassAt: number | null): void {
  db.run("UPDATE premortem_pass_state SET arrival_seq = ?, last_pass_at = ? WHERE id = 1", [
    arrivalSeq,
    lastPassAt,
  ]);
}

function arrivalOf(db: Database, itemId: string): number {
  const row = db.query("SELECT seq FROM item_arrival WHERE item_id = ?").get(itemId) as {
    seq: number;
  };
  return row.seq;
}

describe("discoverClosedEpics, Linear arm", () => {
  test("discovers a closed project, not an open one, and merges both trackers by arrival", async () => {
    const db = makeDb();
    await seedJiraViaSync(db, { epics: [{ key: "PROJ-1" }] });
    await seedLinearViaSync(db, {
      projects: [
        { id: P1, name: "Closed", updatedAt: "2026-03-01T00:00:00.000Z" },
        { id: OPEN, name: "Open", statusType: "started", updatedAt: "2026-03-02T00:00:00.000Z" },
      ],
    });
    const found = discoverClosedEpics(db, {
      after: 0,
      upTo: Number.MAX_SAFE_INTEGER,
      batchSize: 50,
    });
    expect(found.map((e) => e.itemId).sort((a, b) => a.localeCompare(b))).toEqual([
      "jira:PROJ-1",
      `linear:${P1}`,
    ]);
    const places = found.map((e) => e.arrivalSeq);
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });

  test("resumes strictly after a place across both arms", async () => {
    const db = makeDb();
    await seedLinearViaSync(db, {
      projects: [
        { id: P1, name: "A", updatedAt: "2026-03-01T00:00:00.000Z" },
        { id: P2, name: "B", updatedAt: "2026-03-05T00:00:00.000Z" },
      ],
    });
    const found = discoverClosedEpics(db, {
      after: arrivalOf(db, `linear:${P1}`),
      upTo: Number.MAX_SAFE_INTEGER,
      batchSize: 50,
    });
    expect(found.map((e) => e.itemId)).toEqual([`linear:${P2}`]);
  });

  test("a batch is cut to batchSize after the merge", async () => {
    const db = makeDb();
    await seedJiraViaSync(db, { epics: [{ key: "PROJ-1" }, { key: "PROJ-2" }] });
    await seedLinearViaSync(db, {
      projects: [{ id: P1, name: "A", updatedAt: "2026-03-01T00:00:00.000Z" }],
    });
    expect(
      discoverClosedEpics(db, { after: 0, upTo: Number.MAX_SAFE_INTEGER, batchSize: 2 }),
    ).toHaveLength(2);
  });

  test("a project with status unknown is never discovered", async () => {
    const db = makeDb();
    await seedLinearViaSync(db, { projects: [{ id: P1, name: "Odd", statusType: "mystery" }] });
    expect(
      discoverClosedEpics(db, { after: 0, upTo: Number.MAX_SAFE_INTEGER, batchSize: 50 }),
    ).toEqual([]);
  });
});

describe("mayBeUnminedEpics", () => {
  const OLD = "2026-03-01T00:00:00.000Z";
  const oldMs = Date.parse(OLD);

  test("counts a closed project that arrived at or before the place, with no evidence", async () => {
    const db = makeDb();
    await seedLinearViaSync(db, { projects: [{ id: P1, name: "A", updatedAt: OLD }] });
    const place = arrivalOf(db, `linear:${P1}`);
    setPassState(db, place, 1);
    expect(mayBeUnminedEpics(db, LINEAR_TRACKER)).toBe(1);
    setPassState(db, place - 1, 1);
    expect(mayBeUnminedEpics(db, LINEAR_TRACKER)).toBe(0);
  });

  test("does not count a newer, an open or an evidenced project", async () => {
    const db = makeDb();
    await seedLinearViaSync(db, {
      projects: [
        { id: OPEN, name: "Open", statusType: "started", updatedAt: OLD },
        { id: P2, name: "Evidenced", updatedAt: OLD },
        { id: P1, name: "Newer", updatedAt: OLD },
      ],
    });
    setPassState(db, arrivalOf(db, `linear:${P1}`) - 1, 1);
    db.run(
      `INSERT INTO premortem_theme (id, service, label, normalized, status, confidence, updated_at)
       VALUES ('t1', 'acme/x', 'l', 'l', 'extracted', 0.5, 1)`,
    );
    db.run(
      `INSERT INTO premortem_theme_evidence (theme_id, item_id, evidence_key, label, occurred_at)
       VALUES ('t1', ?, 'k', 'l', 1)`,
      [`linear:${P2}`],
    );
    expect(mayBeUnminedEpics(db, LINEAR_TRACKER)).toBe(0);
  });

  test("is 0 when the pass has never run", async () => {
    const db = makeDb();
    await seedLinearViaSync(db, { projects: [{ id: P1, name: "A", updatedAt: OLD }] });
    setPassState(db, arrivalOf(db, `linear:${P1}`), null);
    expect(mayBeUnminedEpics(db, LINEAR_TRACKER)).toBe(0);
  });

  test("a project that was mined and produced no theme is still counted (an upper bound)", async () => {
    const db = makeDb();
    await seedLinearViaSync(db, { projects: [{ id: P1, name: "A", updatedAt: OLD }] });
    const r = await runPremortemPass(db, {
      nowMs: oldMs + 10,
      maxLlmCalls: 5,
      llm: { complete: async () => JSON.stringify({ themes: [] }) },
    });
    expect(r.noModel).toBe(false);
    expect(mayBeUnminedEpics(db, LINEAR_TRACKER)).toBe(1);
  });
});

describe("runPremortemPass over both trackers", () => {
  test("a batch holding both writes evidence keyed by item id and the affected repo", async () => {
    const db = makeDb();
    await seedJiraViaSync(db, {
      epics: [{ key: "PROJ-1" }],
      children: [{ key: "PROJ-2", parentKey: "PROJ-1" }],
    });
    await seedLinearViaSync(db, {
      projects: [
        { id: P1, name: "Closed", updatedAt: "2026-03-01T00:00:00.000Z", content: "spec" },
      ],
      issues: [{ identifier: "ENG-1", projectId: P1 }],
    });
    const times = { openedAtMs: 1_000, mergedAtMs: 2_000 };
    upsertPrNamingIssue(db, { title: "Fix PROJ-2", repo: "acme/billing-api", ...times });
    upsertPrNamingIssue(db, { title: "Fix ENG-1", repo: "acme/billing-api", ...times });

    const r = await runPremortemPass(db, {
      nowMs: 100,
      maxLlmCalls: 5,
      llm: {
        complete: async () =>
          JSON.stringify({
            themes: [{ label: "rate limits", sources: ["jira:PROJ-1", `linear:${P1}`] }],
          }),
      },
    });
    expect(r.noModel).toBe(false);
    const rows = db
      .query("SELECT item_id FROM premortem_theme_evidence ORDER BY item_id")
      .all() as Array<{ item_id: string }>;
    expect(rows.map((x) => x.item_id)).toEqual(["jira:PROJ-1", `linear:${P1}`]);
    const theme = db.query("SELECT service FROM premortem_theme").get() as { service: string };
    expect(theme.service).toBe("acme/billing-api");
  });
});
