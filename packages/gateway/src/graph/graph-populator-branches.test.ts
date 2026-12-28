/**
 * Branch-coverage tests for graph-populator.ts.
 *
 * Uses Database(":memory:") + createMemoryIndexDb() (which runs all migrations
 * via LocalIndex.ensureSchema).  Each test calls syncGraphFromIndexedItem
 * directly and asserts concrete DB rows.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { syncGraphFromIndexedItem } from "./graph-populator.ts";
import { countEntities, countRelations } from "./testing/graph-populator-branches.test-helpers.ts";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const openedDbs: Database[] = [];

function freshDb(): Database {
  const db = createMemoryIndexDb();
  openedDbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of openedDbs.splice(0)) {
    db.close();
  }
});

function allRelationTypes(db: Database): string[] {
  const rows = db.query("SELECT DISTINCT type FROM graph_relation ORDER BY type").all() as Array<{
    type: string;
  }>;
  return rows.map((r) => r.type);
}

function insertPerson(db: Database, id: string, displayName: string | null): void {
  // Insert a person row so personDisplayName() can look it up.
  // person schema: id, display_name, canonical_email (no 'email' column).
  db.run(`INSERT OR IGNORE INTO person (id, display_name, canonical_email) VALUES (?, ?, ?)`, [
    id,
    displayName,
    `${id}@example.com`,
  ]);
}

// ---------------------------------------------------------------------------
// syncGraphFromIndexedItem — top-level guards
// ---------------------------------------------------------------------------

describe("syncGraphFromIndexedItem — version guard", () => {
  test("returns early without touching graph tables when schema version < 7", () => {
    // Plain Database(":memory:") has user_version = 0 (< 7) — no migrations run
    const db = new Database(":memory:");
    // Manually create the graph_entity table so we can check it stays empty
    db.run(
      `CREATE TABLE graph_entity (id TEXT PRIMARY KEY, type TEXT, external_id TEXT, label TEXT, service TEXT, metadata TEXT)`,
    );
    db.run(
      `CREATE TABLE graph_relation (from_id TEXT, to_id TEXT, type TEXT, weight INTEGER, created_at INTEGER)`,
    );

    syncGraphFromIndexedItem(db, {
      id: "pr:1",
      service: "github",
      type: "pr",
      title: "My PR",
      bodyPreview: null,
      authorId: null,
      metadata: {},
    });

    const count = db.query("SELECT COUNT(*) AS c FROM graph_entity").get() as { c: number };
    expect(count.c).toBe(0);
  });
});

describe("syncGraphFromIndexedItem — unknown type guard", () => {
  test("returns early for a type not in ITEM_LINKED_ENTITY_TYPES", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "blah:1",
      service: "unknown",
      type: "not_a_real_type",
      title: "Whatever",
      bodyPreview: null,
      authorId: null,
      metadata: {},
    });
    const count = db.query("SELECT COUNT(*) AS c FROM graph_entity").get() as { c: number };
    expect(count.c).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// syncPrGraph — branch matrix
// ---------------------------------------------------------------------------

describe("syncPrGraph", () => {
  test("PR with repo (via 'repo' key), authorId, and merged commit creates all edges", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "github:pull:99",
      service: "github",
      type: "pr",
      title: "Add feature",
      bodyPreview: null,
      authorId: "user:42",
      metadata: {
        repo: "acme/app",
        merged: true,
        merge_commit_sha: "deadbeef1234",
        user: "alice",
      },
    });

    expect(countEntities(db, "pr")).toBe(1);
    expect(countEntities(db, "repo")).toBe(1);
    expect(countEntities(db, "person")).toBe(1);
    expect(countEntities(db, "commit")).toBe(1);
    expect(countRelations(db, "targets")).toBe(1);
    expect(countRelations(db, "authored")).toBe(1);
    expect(countRelations(db, "merged_as")).toBe(1);
  });

  test("PR with repo via 'project' fallback (no 'repo' key)", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "gitlab:mr:5",
      service: "gitlab",
      type: "pr",
      title: "MR title",
      bodyPreview: null,
      authorId: null,
      metadata: { project: "group/project" },
    });

    expect(countEntities(db, "repo")).toBe(1);
    const repoRow = db.query("SELECT external_id FROM graph_entity WHERE type = 'repo'").get() as {
      external_id: string;
    };
    expect(repoRow.external_id).toBe("gitlab:group/project");
  });

  test("PR without repo metadata creates only the pr entity (no targets edge)", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "github:pull:7",
      service: "github",
      type: "pr",
      title: "No repo PR",
      bodyPreview: null,
      authorId: null,
      metadata: {},
    });

    expect(countEntities(db, "pr")).toBe(1);
    expect(countEntities(db, "repo")).toBe(0);
    expect(allRelationTypes(db)).not.toContain("targets");
  });

  test("PR with empty authorId string skips person entity", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "github:pull:8",
      service: "github",
      type: "pr",
      title: "No author",
      bodyPreview: null,
      authorId: "",
      metadata: {},
    });

    expect(countEntities(db, "person")).toBe(0);
    expect(countRelations(db, "authored")).toBe(0);
  });

  test("PR merged=false skips merged_as edge even when merge_commit_sha present", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "github:pull:9",
      service: "github",
      type: "pr",
      title: "Open PR",
      bodyPreview: null,
      authorId: null,
      metadata: { merged: false, merge_commit_sha: "abc123" },
    });

    expect(countRelations(db, "merged_as")).toBe(0);
  });

  test("PR merged=true but no merge_commit_sha skips merged_as edge", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "github:pull:10",
      service: "github",
      type: "pr",
      title: "Merged PR no sha",
      bodyPreview: null,
      authorId: null,
      metadata: { merged: true },
    });

    expect(countRelations(db, "merged_as")).toBe(0);
  });

  test("PR author label uses personDisplayName when person row exists with display_name", () => {
    const db = freshDb();
    insertPerson(db, "user:77", "Alice Wonderland");
    syncGraphFromIndexedItem(db, {
      id: "github:pull:11",
      service: "github",
      type: "pr",
      title: "Alice PR",
      bodyPreview: null,
      authorId: "user:77",
      metadata: {},
    });

    const row = db.query("SELECT label FROM graph_entity WHERE type = 'person'").get() as {
      label: string;
    };
    expect(row.label).toBe("Alice Wonderland");
  });

  test("PR author label falls back to 'user' metadata when person has no display_name", () => {
    const db = freshDb();
    insertPerson(db, "user:88", null);
    syncGraphFromIndexedItem(db, {
      id: "github:pull:12",
      service: "github",
      type: "pr",
      title: "PR with user meta",
      bodyPreview: null,
      authorId: "user:88",
      metadata: { user: "bob_the_builder" },
    });

    const row = db.query("SELECT label FROM graph_entity WHERE type = 'person'").get() as {
      label: string;
    };
    expect(row.label).toBe("bob_the_builder");
  });

  test("PR author label falls back to authorId when neither display_name nor user metadata", () => {
    const db = freshDb();
    // No person row inserted — personDisplayName returns null; no user metadata
    syncGraphFromIndexedItem(db, {
      id: "github:pull:13",
      service: "github",
      type: "pr",
      title: "PR fallback label",
      bodyPreview: null,
      authorId: "raw:user:id:99",
      metadata: {},
    });

    const row = db.query("SELECT label FROM graph_entity WHERE type = 'person'").get() as {
      label: string;
    };
    expect(row.label).toBe("raw:user:id:99");
  });

  test("PR author label: person row exists but display_name is whitespace-only → falls back", () => {
    const db = freshDb();
    insertPerson(db, "user:55", "   ");
    syncGraphFromIndexedItem(db, {
      id: "github:pull:14",
      service: "github",
      type: "pr",
      title: "Whitespace name",
      bodyPreview: null,
      authorId: "user:55",
      metadata: { user: "trimmed_fallback" },
    });

    const row = db.query("SELECT label FROM graph_entity WHERE type = 'person'").get() as {
      label: string;
    };
    expect(row.label).toBe("trimmed_fallback");
  });
});

// ---------------------------------------------------------------------------
// syncIssueGraph — branch matrix
// ---------------------------------------------------------------------------

describe("syncIssueGraph", () => {
  test("issue with repo and authorId creates belongs_to and opened edges", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "github:issue:5",
      service: "github",
      type: "issue",
      title: "Bug report",
      bodyPreview: null,
      authorId: "user:10",
      metadata: { repo: "acme/app" },
    });

    expect(countEntities(db, "issue")).toBe(1);
    expect(countEntities(db, "repo")).toBe(1);
    expect(countEntities(db, "person")).toBe(1);
    expect(countRelations(db, "belongs_to")).toBe(1);
    expect(countRelations(db, "opened")).toBe(1);
  });

  test("issue without repo metadata skips belongs_to edge", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "github:issue:6",
      service: "github",
      type: "issue",
      title: "No repo issue",
      bodyPreview: null,
      authorId: null,
      metadata: {},
    });

    expect(countEntities(db, "issue")).toBe(1);
    expect(countEntities(db, "repo")).toBe(0);
    expect(countRelations(db, "belongs_to")).toBe(0);
  });

  test("issue with empty authorId string skips person entity and opened edge", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "github:issue:7",
      service: "github",
      type: "issue",
      title: "Anonymous issue",
      bodyPreview: null,
      authorId: "",
      metadata: {},
    });

    expect(countEntities(db, "person")).toBe(0);
    expect(countRelations(db, "opened")).toBe(0);
  });

  test("issue author label: personDisplayName available", () => {
    const db = freshDb();
    insertPerson(db, "user:33", "Carol Smith");
    syncGraphFromIndexedItem(db, {
      id: "github:issue:8",
      service: "github",
      type: "issue",
      title: "Carol's issue",
      bodyPreview: null,
      authorId: "user:33",
      metadata: {},
    });

    const row = db.query("SELECT label FROM graph_entity WHERE type = 'person'").get() as {
      label: string;
    };
    expect(row.label).toBe("Carol Smith");
  });

  test("issue author label: fallback to 'user' metadata", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "github:issue:9",
      service: "github",
      type: "issue",
      title: "Issue user fallback",
      bodyPreview: null,
      authorId: "no-such-person",
      metadata: { user: "dave_handle" },
    });

    const row = db.query("SELECT label FROM graph_entity WHERE type = 'person'").get() as {
      label: string;
    };
    expect(row.label).toBe("dave_handle");
  });

  test("issue author label: fallback to authorId when no display_name or user meta", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "github:issue:10",
      service: "github",
      type: "issue",
      title: "Issue raw id",
      bodyPreview: null,
      authorId: "raw:author:id",
      metadata: {},
    });

    const row = db.query("SELECT label FROM graph_entity WHERE type = 'person'").get() as {
      label: string;
    };
    expect(row.label).toBe("raw:author:id");
  });
});

// ---------------------------------------------------------------------------
// stringField — edge cases via metadata paths
// ---------------------------------------------------------------------------

describe("stringField edge cases (exercised via metadata lookup)", () => {
  test("metadata value is a number (not string) → field treated as absent", () => {
    const db = freshDb();
    // sha is a number → stringField returns undefined → syncGitCommitGraph returns early
    syncGraphFromIndexedItem(db, {
      id: "fs:commit:numeric-sha",
      service: "filesystem",
      type: "git_commit",
      title: "Numeric sha",
      bodyPreview: null,
      authorId: null,
      metadata: { sha: 12345 },
    });

    expect(countEntities(db, "commit")).toBe(0);
  });

  test("metadata value is an empty string → field treated as absent", () => {
    const db = freshDb();
    // sha is "" → stringField returns undefined → syncGitCommitGraph returns early
    syncGraphFromIndexedItem(db, {
      id: "fs:commit:empty-sha",
      service: "filesystem",
      type: "git_commit",
      title: "Empty sha",
      bodyPreview: null,
      authorId: null,
      metadata: { sha: "" },
    });

    expect(countEntities(db, "commit")).toBe(0);
  });
});
