import type { Database } from "bun:sqlite";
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

// ---------------------------------------------------------------------------
// syncMessageGraph — branch matrix
// ---------------------------------------------------------------------------

describe("syncMessageGraph", () => {
  test("message with authorId and channel creates posted and belongs_to edges", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "slack:msg:abc",
      service: "slack",
      type: "message",
      title: "Hello world",
      bodyPreview: null,
      authorId: "user:slack:1",
      metadata: { channel: "C123GENERAL" },
    });

    expect(countEntities(db, "message")).toBe(1);
    expect(countEntities(db, "person")).toBe(1);
    expect(countEntities(db, "channel")).toBe(1);
    expect(countRelations(db, "posted")).toBe(1);
    expect(countRelations(db, "belongs_to")).toBe(1);
  });

  test("message with null authorId skips person and posted edge", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "slack:msg:xyz",
      service: "slack",
      type: "message",
      title: "Bot message",
      bodyPreview: null,
      authorId: null,
      metadata: { channel: "C456BOT" },
    });

    expect(countEntities(db, "message")).toBe(1);
    expect(countEntities(db, "person")).toBe(0);
    expect(countRelations(db, "posted")).toBe(0);
    expect(countRelations(db, "belongs_to")).toBe(1);
  });

  test("message without channel metadata skips channel entity and belongs_to edge", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "slack:msg:noc",
      service: "slack",
      type: "message",
      title: "DM message",
      bodyPreview: null,
      authorId: null,
      metadata: {},
    });

    expect(countEntities(db, "channel")).toBe(0);
    expect(countRelations(db, "belongs_to")).toBe(0);
  });

  test("message authorId uses 'user' metadata as label fallback when no display_name", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "slack:msg:meta",
      service: "slack",
      type: "message",
      title: "User meta fallback",
      bodyPreview: null,
      authorId: "unknown:person:7",
      metadata: { user: "eva_user" },
    });

    const row = db.query("SELECT label FROM graph_entity WHERE type = 'person'").get() as {
      label: string;
    };
    expect(row.label).toBe("eva_user");
  });
});

// ---------------------------------------------------------------------------
// syncGitCommitGraph — branch matrix
// ---------------------------------------------------------------------------

describe("syncGitCommitGraph", () => {
  test("git_commit without sha metadata returns early (no entities created)", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "fs:commit:no-sha",
      service: "filesystem",
      type: "git_commit",
      title: "Missing sha",
      bodyPreview: null,
      authorId: null,
      metadata: { repoRoot: "/home/user/project" },
    });

    expect(countEntities(db, "commit")).toBe(0);
  });

  test("git_commit with sha but no repoRoot creates commit entity with no in_repo edge", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "fs:commit:abc",
      service: "filesystem",
      type: "git_commit",
      title: "Some commit",
      bodyPreview: null,
      authorId: null,
      metadata: { sha: "abc123def456" },
    });

    expect(countEntities(db, "commit")).toBe(1);
    expect(countEntities(db, "workspace")).toBe(0);
    expect(countRelations(db, "in_repo")).toBe(0);
  });

  test("git_commit with sha and repoRoot creates commit + workspace + in_repo edge", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "fs:commit:full",
      service: "filesystem",
      type: "git_commit",
      title: "Full commit",
      bodyPreview: null,
      authorId: null,
      metadata: { sha: "deadcafe0000", repoRoot: "/home/user/project" },
    });

    expect(countEntities(db, "commit")).toBe(1);
    expect(countEntities(db, "workspace")).toBe(1);
    expect(countRelations(db, "in_repo")).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// syncDependencyGraph — branch matrix
// ---------------------------------------------------------------------------

describe("syncDependencyGraph", () => {
  test("dependency without packageName returns early (no entities)", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "fs:dep:no-name",
      service: "filesystem",
      type: "dependency",
      title: "No name",
      bodyPreview: null,
      authorId: null,
      metadata: { version: "1.0.0" },
    });

    expect(countEntities(db, "package")).toBe(0);
  });

  test("dependency without version returns early (no entities)", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "fs:dep:no-ver",
      service: "filesystem",
      type: "dependency",
      title: "No version",
      bodyPreview: null,
      authorId: null,
      metadata: { packageName: "lodash" },
    });

    expect(countEntities(db, "package")).toBe(0);
  });

  test("dependency with packageName and version but no repoRoot creates package only", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "fs:dep:lodash",
      service: "filesystem",
      type: "dependency",
      title: "lodash@4.17.21",
      bodyPreview: null,
      authorId: null,
      metadata: { packageName: "lodash", version: "4.17.21" },
    });

    expect(countEntities(db, "package")).toBe(1);
    expect(countEntities(db, "workspace")).toBe(0);
    expect(countRelations(db, "depends_on")).toBe(0);
  });

  test("dependency with packageName, version, and repoRoot creates full depends_on edge", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "fs:dep:express",
      service: "filesystem",
      type: "dependency",
      title: "express@4.18.0",
      bodyPreview: null,
      authorId: null,
      metadata: { packageName: "express", version: "4.18.0", repoRoot: "/home/user/app" },
    });

    expect(countEntities(db, "package")).toBe(1);
    expect(countEntities(db, "workspace")).toBe(1);
    expect(countRelations(db, "depends_on")).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// syncCodeSymbolGraph — branch matrix
// ---------------------------------------------------------------------------

describe("syncCodeSymbolGraph", () => {
  test("code_symbol without file returns early (no entities)", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "fs:sym:no-file",
      service: "filesystem",
      type: "code_symbol",
      title: "myFunc",
      bodyPreview: null,
      authorId: null,
      metadata: { name: "myFunc" },
    });

    expect(countEntities(db, "symbol")).toBe(0);
  });

  test("code_symbol without name returns early (no entities)", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "fs:sym:no-name",
      service: "filesystem",
      type: "code_symbol",
      title: "unknown",
      bodyPreview: null,
      authorId: null,
      metadata: { file: "src/index.ts" },
    });

    expect(countEntities(db, "symbol")).toBe(0);
  });

  test("code_symbol with file and name but no repoRoot creates symbol only", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "fs:sym:bare",
      service: "filesystem",
      type: "code_symbol",
      title: "bareFunc",
      bodyPreview: null,
      authorId: null,
      metadata: { file: "src/util.ts", name: "bareFunc" },
    });

    expect(countEntities(db, "symbol")).toBe(1);
    const sym = db.query("SELECT label FROM graph_entity WHERE type = 'symbol'").get() as {
      label: string;
    };
    expect(sym.label).toBe("bareFunc — src/util.ts");
    expect(countEntities(db, "source_file")).toBe(0);
    expect(countRelations(db, "defined_in")).toBe(0);
  });

  test("code_symbol with file, name, and repoRoot creates symbol + source_file + workspace with defined_in and in_repo edges", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "fs:sym:full",
      service: "filesystem",
      type: "code_symbol",
      title: "fullFunc",
      bodyPreview: null,
      authorId: null,
      metadata: { file: "src/main.ts", name: "fullFunc", repoRoot: "/home/user/repo" },
    });

    expect(countEntities(db, "symbol")).toBe(1);
    expect(countEntities(db, "source_file")).toBe(1);
    expect(countEntities(db, "workspace")).toBe(1);
    expect(countRelations(db, "defined_in")).toBe(1);
    expect(countRelations(db, "in_repo")).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// syncApiEndpointGraph — service_name fallback
// ---------------------------------------------------------------------------

describe("syncApiEndpointGraph", () => {
  test("api_endpoint with no service_name metadata uses 'unknown' as service label", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "openapi:ep:no-svc",
      service: "openapi",
      type: "api_endpoint",
      title: "GET /health",
      bodyPreview: null,
      authorId: null,
      metadata: {},
    });

    const svc = db
      .query("SELECT external_id, label FROM graph_entity WHERE type = 'service'")
      .get() as { external_id: string; label: string };
    expect(svc.label).toBe("unknown");
    expect(svc.external_id).toBe("openapi:service:unknown");
  });
});

// ---------------------------------------------------------------------------
// syncObsidianNoteGraph — additional branch coverage
// ---------------------------------------------------------------------------

describe("syncObsidianNoteGraph — extra branches", () => {
  test("obsidian_note with vault_id present in metadata sets vault_id in entity metadata", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "obsidian:v1#Note.md",
      service: "obsidian",
      type: "obsidian_note",
      title: "Note",
      bodyPreview: null,
      authorId: null,
      metadata: { vault_id: "vault-abc" },
    });

    const row = db
      .query("SELECT metadata FROM graph_entity WHERE type = 'obsidian_note'")
      .get() as { metadata: string };
    const meta = JSON.parse(row.metadata) as { vault_id: string };
    expect(meta.vault_id).toBe("vault-abc");
  });

  test("obsidian_note with no vault_id in metadata falls back to 'unknown'", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "obsidian:v2#Note.md",
      service: "obsidian",
      type: "obsidian_note",
      title: "Note2",
      bodyPreview: null,
      authorId: null,
      metadata: {},
    });

    const row = db
      .query("SELECT metadata FROM graph_entity WHERE type = 'obsidian_note'")
      .get() as { metadata: string };
    const meta = JSON.parse(row.metadata) as { vault_id: string };
    expect(meta.vault_id).toBe("unknown");
  });

  test("obsidian_note: resolved_wikilink_ids not an array → no backlinks edges", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "obsidian:v3#Note.md",
      service: "obsidian",
      type: "obsidian_note",
      title: "Note3",
      bodyPreview: null,
      authorId: null,
      metadata: { vault_id: "v3", resolved_wikilink_ids: "not-an-array" },
    });

    expect(countRelations(db, "backlinks")).toBe(0);
  });

  test("obsidian_note: empty-string target in wikilink_ids array is skipped", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "obsidian:v4#Note.md",
      service: "obsidian",
      type: "obsidian_note",
      title: "Note4",
      bodyPreview: null,
      authorId: null,
      metadata: { vault_id: "v4", resolved_wikilink_ids: ["", "   "] },
    });

    expect(countRelations(db, "backlinks")).toBe(0);
  });

  test("obsidian_note: numeric entry in wikilink_ids array is skipped (not a string)", () => {
    const db = freshDb();
    syncGraphFromIndexedItem(db, {
      id: "obsidian:v5#Note.md",
      service: "obsidian",
      type: "obsidian_note",
      title: "Note5",
      bodyPreview: null,
      authorId: null,
      metadata: { vault_id: "v5", resolved_wikilink_ids: [42, true, null] },
    });

    expect(countRelations(db, "backlinks")).toBe(0);
  });

  test("obsidian_note: target id in wikilink_ids not in DB (tgt === null) → no backlink", () => {
    const db = freshDb();
    // Target note id doesn't exist in graph_entity — tgt query returns null
    syncGraphFromIndexedItem(db, {
      id: "obsidian:v6#Note.md",
      service: "obsidian",
      type: "obsidian_note",
      title: "Note6",
      bodyPreview: null,
      authorId: null,
      metadata: { vault_id: "v6", resolved_wikilink_ids: ["obsidian:v6#NonExistent.md"] },
    });

    expect(countRelations(db, "backlinks")).toBe(0);
  });
});
