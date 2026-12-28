import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { FLEET_SUBJECTS_V63_SQL } from "../index/fleet-subjects-v63-sql.ts";
import { FLEET_V60_SQL } from "../index/fleet-v60-sql.ts";
import { FleetStore } from "./fleet-store.ts";

let db: Database;
let store: FleetStore;

beforeEach(() => {
  db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  db.exec(FLEET_V60_SQL);
  for (const stmt of FLEET_SUBJECTS_V63_SQL) db.exec(stmt);
  store = new FleetStore(db);
});

/**
 * Shared helper for the digest-read tests below: one brief, defaulted so callers state only what
 * they mean. Opens its own run per call — sharing one `runId` across a whole test (via a
 * module-level `beforeEach`) would add an extra `fleet_run` row that pre-existing tests like
 * `pruneRuns` never expected and do not filter out.
 */
function insertBrief(b: {
  jobId: string;
  subjectKey?: string;
  createdAt: number;
  expiresAt?: number;
}): void {
  const runId = store.openRun({
    startedAt: b.createdAt,
    hostPower: "ac",
    hostIdleMs: 0,
    hostSource: "measured",
    remoteCallBudget: 0,
  });
  store.recordBrief({
    runId,
    jobId: b.jobId,
    subjectKey: b.subjectKey ?? b.jobId,
    agentMethod: "agents.catchup",
    briefMarkdown: "x",
    findingsJson: "{}",
    synthesisJson: null,
    createdAt: b.createdAt,
    expiresAt: b.expiresAt ?? b.createdAt + 86_400_000,
  });
}

describe("briefPairForSubject implements spec § 2.1", () => {
  test("prefers the newest brief BEFORE the window over an in-window one", () => {
    // Window is [1000, now]. Briefs at 500, 1100, 1200 — an hourly-job shape.
    insertBrief({ jobId: "j", createdAt: 500 });
    insertBrief({ jobId: "j", createdAt: 1100 });
    insertBrief({ jobId: "j", createdAt: 1200 });
    const pair = store.briefPairForSubject({
      jobId: "j",
      subjectKey: "j",
      windowStartMs: 1000,
      now: 9999,
    });
    expect(pair.current?.createdAt).toBe(1200);
    expect(pair.predecessor?.createdAt).toBe(500); // NOT 1100
  });

  test("falls back to the oldest in-window brief when nothing precedes the window", () => {
    insertBrief({ jobId: "j", createdAt: 1100 });
    insertBrief({ jobId: "j", createdAt: 1200 });
    const pair = store.briefPairForSubject({
      jobId: "j",
      subjectKey: "j",
      windowStartMs: 1000,
      now: 9999,
    });
    expect(pair.current?.createdAt).toBe(1200);
    expect(pair.predecessor?.createdAt).toBe(1100);
  });

  test("a lone brief has no predecessor", () => {
    insertBrief({ jobId: "j", createdAt: 1100 });
    const pair = store.briefPairForSubject({
      jobId: "j",
      subjectKey: "j",
      windowStartMs: 1000,
      now: 9999,
    });
    expect(pair.current?.createdAt).toBe(1100);
    expect(pair.predecessor).toBeUndefined();
  });

  test("two briefs sharing a timestamp: the tied row is the predecessor, not skipped", () => {
    // `fleet_brief` has no per-job uniqueness on `created_at` and `recordBrief` takes a
    // caller-supplied clock, so a tie is expressible. The old `created_at < current.createdAt`
    // fallback excluded BOTH tied rows and jumped to an older brief — reporting a comparison span
    // against the wrong one. Nothing precedes the window here, so this is spec § 2.1 case 2.
    insertBrief({ jobId: "j", createdAt: 5000 });
    insertBrief({ jobId: "j", createdAt: 5000 });
    const pair = store.briefPairForSubject({
      jobId: "j",
      subjectKey: "j",
      windowStartMs: 4000,
      now: 9999,
    });
    expect(pair.current).toBeDefined();
    expect(pair.predecessor).toBeDefined();
    expect(pair.predecessor?.createdAt).toBe(5000);
    // The pair must be two DIFFERENT rows — a brief is never its own predecessor.
    expect(pair.predecessor?.id).not.toBe(pair.current?.id);
  });

  test("current is deterministic when timestamps tie", () => {
    insertBrief({ jobId: "j", createdAt: 5000 });
    insertBrief({ jobId: "j", createdAt: 5000 });
    const ids = new Set(
      Array.from(
        { length: 10 },
        () =>
          store.briefPairForSubject({ jobId: "j", subjectKey: "j", windowStartMs: 4000, now: 9999 })
            .current?.id,
      ),
    );
    // `ORDER BY created_at DESC` alone leaves the winner to SQLite; the digest claims the same
    // database renders the same report, so the tie-break has to be part of the ordering.
    expect(ids.size).toBe(1);
  });

  test("a future-dated brief is never selected as current", () => {
    // An NTP correction moving the clock backwards leaves rows ahead of `now`, and their expiry is
    // ahead too, so the retention filter alone does not exclude them.
    insertBrief({ jobId: "j", createdAt: 1200 });
    insertBrief({ jobId: "j", createdAt: 99_000 });
    const pair = store.briefPairForSubject({
      jobId: "j",
      subjectKey: "j",
      windowStartMs: 1000,
      now: 5000,
    });
    expect(pair.current?.createdAt).toBe(1200);
  });

  test("expired briefs are invisible to both halves", () => {
    insertBrief({ jobId: "j", createdAt: 500, expiresAt: 600 });
    insertBrief({ jobId: "j", createdAt: 1200 });
    const pair = store.briefPairForSubject({
      jobId: "j",
      subjectKey: "j",
      windowStartMs: 1000,
      now: 9999,
    });
    expect(pair.predecessor).toBeUndefined();
  });

  test("(red-prove) the oldest-in-window fallback is subject-scoped too", () => {
    // Nothing precedes the window, so the pair falls back to the OLDEST brief inside it. Without
    // `subject_key = ?` on that query, subject a's predecessor would be subject b's earlier brief.
    insertBrief({ jobId: "bus", subjectKey: "paths:b", createdAt: 1100 });
    insertBrief({ jobId: "bus", subjectKey: "paths:a", createdAt: 1200 });
    insertBrief({ jobId: "bus", subjectKey: "paths:a", createdAt: 1500 });
    const pair = store.briefPairForSubject({
      jobId: "bus",
      subjectKey: "paths:a",
      windowStartMs: 1000,
      now: 2000,
    });
    expect(pair.current?.createdAt).toBe(1500);
    expect(pair.predecessor?.createdAt).toBe(1200);
    expect(pair.predecessor?.subjectKey).toBe("paths:a");
  });
});

describe("jobIdsWithBriefsInWindow", () => {
  test("returns distinct ids inside the window only, sorted", () => {
    insertBrief({ jobId: "b", createdAt: 1100 });
    insertBrief({ jobId: "a", createdAt: 1100 });
    insertBrief({ jobId: "a", createdAt: 1200 });
    insertBrief({ jobId: "old", createdAt: 500 });
    expect(store.jobIdsWithBriefsInWindow({ windowStartMs: 1000, now: 9999 })).toEqual(["a", "b"]);
  });

  // I1 red-prove: `briefPairForSubject`'s `current` arm carries `created_at <= now` (an NTP
  // correction can leave a future-dated row whose `expires_at` is future too, so it passes the
  // retention filter alone). This query must agree, or a future-dated brief puts a job in the
  // union while `briefPairForSubject` then finds no `current` for it — reported as
  // `noBriefInWindow` for a job that in fact produced a brief.
  test("excludes a future-dated brief, matching briefPairForSubject's own bound", () => {
    insertBrief({ jobId: "j", createdAt: 99_000 });
    expect(store.jobIdsWithBriefsInWindow({ windowStartMs: 1000, now: 5000 })).toEqual([]);
  });
});

describe("subject-scoped brief reads", () => {
  test("briefPairForSubject pairs within ONE subject, never across subjects of a job", () => {
    insertBrief({ jobId: "bus", subjectKey: "paths:a", createdAt: 100 });
    insertBrief({ jobId: "bus", subjectKey: "paths:b", createdAt: 150 });
    insertBrief({ jobId: "bus", subjectKey: "paths:a", createdAt: 5000 });
    const pair = store.briefPairForSubject({
      jobId: "bus",
      subjectKey: "paths:a",
      windowStartMs: 1000,
      now: 6000,
    });
    expect(pair.current?.createdAt).toBe(5000);
    expect(pair.predecessor?.createdAt).toBe(100);
    expect(pair.predecessor?.subjectKey).toBe("paths:a");
  });

  test("subjectKeysWithBriefsInWindow is distinct and code-unit sorted", () => {
    insertBrief({ jobId: "bus", subjectKey: "paths:b", createdAt: 2000 });
    insertBrief({ jobId: "bus", subjectKey: "paths:a", createdAt: 2001 });
    insertBrief({ jobId: "bus", subjectKey: "paths:a", createdAt: 2002 });
    insertBrief({ jobId: "other", subjectKey: "paths:z", createdAt: 2003 });
    expect(
      store.subjectKeysWithBriefsInWindow({ jobId: "bus", windowStartMs: 1000, now: 3000 }),
    ).toEqual(["paths:a", "paths:b"]);
  });

  test("listBriefs filters by subjectKey across jobs", () => {
    insertBrief({ jobId: "j1", subjectKey: "services:checkout", createdAt: 2000 });
    insertBrief({ jobId: "j2", subjectKey: "services:checkout", createdAt: 2001 });
    insertBrief({ jobId: "j2", subjectKey: "services:billing", createdAt: 2002 });
    const rows = store.listBriefs({ limit: 10, subjectKey: "services:checkout", now: 3000 });
    expect(rows.map((r) => r.jobId).sort()).toEqual(["j1", "j2"]);
  });

  test("closeRun persists subject counters", () => {
    const runId = store.openRun({
      startedAt: 1,
      hostPower: "ac",
      hostIdleMs: 0,
      hostSource: "measured",
      remoteCallBudget: 0,
    });
    store.closeRun(runId, {
      endedAt: 2,
      outcome: "completed",
      jobsInScope: 1,
      jobsAttempted: 1,
      jobsCompleted: 1,
      jobsSkippedNotDue: 0,
      remoteCallsMade: 0,
      subjectsInScope: 4,
      subjectsAttempted: 4,
      subjectsCompleted: 3,
    });
    const row = db
      .query(
        "SELECT subjects_in_scope, subjects_attempted, subjects_completed FROM fleet_run WHERE id = ?",
      )
      .get(runId) as {
      subjects_in_scope: number;
      subjects_attempted: number;
      subjects_completed: number;
    };
    expect(row).toEqual({ subjects_in_scope: 4, subjects_attempted: 4, subjects_completed: 3 });
  });
});

describe("listBriefs card filters (agentMethod / nonSweep / withMarkdown)", () => {
  let A: string;
  let B: string;
  let C: string;
  let D: string;

  function seed(b: {
    jobId: string;
    subjectKey: string;
    agentMethod: string;
    briefMarkdown: string | null;
    createdAt: number;
  }): string {
    const runId = store.openRun({
      startedAt: b.createdAt,
      hostPower: "ac",
      hostIdleMs: 0,
      hostSource: "measured",
      remoteCallBudget: 0,
    });
    return store.recordBrief({
      runId,
      jobId: b.jobId,
      subjectKey: b.subjectKey,
      agentMethod: b.agentMethod,
      briefMarkdown: b.briefMarkdown,
      findingsJson: "{}",
      synthesisJson: null,
      createdAt: b.createdAt,
      expiresAt: b.createdAt + 86_400_000,
    });
  }

  const now = 10_000;

  beforeEach(() => {
    A = seed({
      jobId: "nightly",
      subjectKey: "nightly",
      agentMethod: "agents.decisions",
      briefMarkdown: "a",
      createdAt: 1000,
    });
    B = seed({
      jobId: "sweep-svc",
      subjectKey: "services:checkout",
      agentMethod: "agents.decisions",
      briefMarkdown: "b",
      createdAt: 2000,
    });
    C = seed({
      jobId: "nightly2",
      subjectKey: "nightly2",
      agentMethod: "agents.decisions",
      briefMarkdown: null,
      createdAt: 3000,
    });
    D = seed({
      jobId: "g",
      subjectKey: "g",
      agentMethod: "agents.glossary",
      briefMarkdown: "d",
      createdAt: 500,
    });
  });

  test("listBriefs filters by agentMethod", () => {
    expect(
      store.listBriefs({ limit: 10, agentMethod: "agents.glossary", now }).map((b) => b.id),
    ).toEqual([D]);
  });

  test("nonSweep keeps only rows whose subject is their job", () => {
    const ids = store
      .listBriefs({ limit: 10, agentMethod: "agents.decisions", nonSweep: true, now })
      .map((b) => b.id);
    expect(ids).not.toContain(B);
    expect(ids).toContain(A);
  });

  test("withMarkdown drops null-markdown rows; the three compose to the card query", () => {
    const rows = store.listBriefs({
      limit: 1,
      agentMethod: "agents.decisions",
      nonSweep: true,
      withMarkdown: true,
      now,
    });
    expect(rows.map((b) => b.id)).toEqual([A]);
  });

  test("false means no filter", () => {
    expect(
      store.listBriefs({
        limit: 10,
        agentMethod: "agents.decisions",
        nonSweep: false,
        withMarkdown: false,
        now,
      }),
    ).toHaveLength(3);
    expect(C).toBeDefined();
  });

  test("every filter at once still binds limit last", () => {
    const rows = store.listBriefs({
      limit: 1,
      jobId: "nightly",
      agentMethod: "agents.decisions",
      nonSweep: true,
      withMarkdown: true,
      now,
    });
    expect(rows.map((b) => b.id)).toEqual([A]);
  });
});
