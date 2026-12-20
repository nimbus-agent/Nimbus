// Phase 12 slice 8 (W9): the local-manifest readers of `nimbus deps audit-history` over real SQLite.

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { upsertIndexedItem } from "../../index/item-store.ts";
import { dependencyItem, freshDb, linkRoot, NOW } from "./__fixtures__/deps-seed.ts";
import {
  DEPS_AUDIT_LOCAL_HISTORY_CAP,
  DEPS_AUDIT_LOCAL_ITEM_CAP,
  sqlDepsAuditLocalReaders,
} from "./deps-audit-queries.ts";
import { DEPS_AUDIT_REMOVED_CAP } from "./deps-audit-removed.ts";

function rawDependency(db: Database, id: string, metadata: Record<string, unknown>): void {
  upsertIndexedItem(db, {
    service: "filesystem",
    type: "dependency",
    externalId: id,
    title: id,
    modifiedAt: NOW,
    syncedAt: NOW,
    metadata,
  });
}

describe("localDependencies", () => {
  test("matches the package case-folded and skips an entry with no root or manifest", () => {
    const db = freshDb();
    dependencyItem(db, "/w", "package.json", "LoDash");
    dependencyItem(db, "/w", "package.json", "react");
    rawDependency(db, "bad", { packageName: "lodash", version: "1" });
    rawDependency(db, "nover", { packageName: "lodash", repoRoot: "/x", manifestPath: "p.json" });
    const read = sqlDepsAuditLocalReaders(db).localDependencies(" lodash ");
    expect(read.truncated).toBe(false);
    expect(read.rows.map((r) => [r.repoRoot, r.manifestPath, r.kind, r.version])).toEqual(
      expect.arrayContaining([
        ["/w", "package.json", "dependency", "^1.0.0"],
        ["/x", "p.json", "dependency", null],
      ]),
    );
    expect(read.rows).toHaveLength(2);
  });

  test("past the item cap the read is truncated", () => {
    const db = freshDb();
    db.run("BEGIN");
    for (let i = 0; i <= DEPS_AUDIT_LOCAL_ITEM_CAP; i++) {
      dependencyItem(db, `/r${String(i)}`, "package.json", "lodash");
    }
    db.run("COMMIT");
    const read = sqlDepsAuditLocalReaders(db).localDependencies("lodash");
    expect(read.truncated).toBe(true);
    expect(read.rows).toHaveLength(DEPS_AUDIT_LOCAL_ITEM_CAP);
  });
});

describe("localHistory", () => {
  test("reads __created, __deleted and version rows of the given items in order, capped", () => {
    const db = freshDb();
    const ins = db.prepare(
      `INSERT INTO item_history (item_id, service, type, key, old_value, new_value, observed_at_ms)
       VALUES (?, 'filesystem', 'dependency', ?, ?, ?, ?)`,
    );
    ins.run("a", "version", "1", "2", 20);
    ins.run("a", "__created", null, null, 10);
    ins.run("a", "kind", "x", "y", 15);
    ins.run("b", "version", "1", "2", 5);
    const reader = sqlDepsAuditLocalReaders(db);
    expect(reader.localHistory(["a"]).rows.map((r) => [r.key, r.observedAtMs])).toEqual([
      ["__created", 10],
      ["version", 20],
    ]);
    db.run("BEGIN");
    for (let i = 0; i <= DEPS_AUDIT_LOCAL_HISTORY_CAP; i++) ins.run("c", "version", null, "v", i);
    db.run("COMMIT");
    ins.finalize();
    const capped = reader.localHistory(["a", "c"]);
    expect(capped.truncated).toBe(true);
    expect(capped.rows).toHaveLength(DEPS_AUDIT_LOCAL_HISTORY_CAP);
    expect(reader.localHistory([])).toEqual({ rows: [], truncated: false });
  });
});

describe("repoUrnForRoot", () => {
  test("a linked root maps to its repository URN; an unlinked one to null (each looked up once)", () => {
    const db = freshDb();
    linkRoot(db, "/w", "github:acme/pay");
    const reader = sqlDepsAuditLocalReaders(db);
    expect(reader.repoUrnForRoot("/w")).toBe("github:acme/pay");
    expect(reader.repoUrnForRoot("/w")).toBe("github:acme/pay");
    expect(reader.repoUrnForRoot("/elsewhere")).toBeNull();
  });
});

describe("removedDependencies", () => {
  test("recovers gone entries by id, skips an id naming another package, and caps the read", () => {
    const db = freshDb();
    // An item with no root names no root key.
    rawDependency(db, "noroot", { packageName: "react" });
    const ins = db.prepare(
      `INSERT INTO item_history (item_id, service, type, key, old_value, new_value, observed_at_ms)
       VALUES (?, 'filesystem', 'dependency', '__created', NULL, NULL, 1)`,
    );
    ins.run("filesystem:dep:abc:x:lodash:y/package.json:react:dependency");
    ins.run("filesystem:dep:abc:package.json:lodash:dependency");
    const reader = sqlDepsAuditLocalReaders(db);
    const one = reader.removedDependencies("lodash");
    expect(one.rows.map((r) => [r.manifestPath, r.removed, r.version])).toEqual([
      ["package.json", true, null],
    ]);
    db.run("BEGIN");
    for (let i = 0; i <= DEPS_AUDIT_REMOVED_CAP; i++) {
      ins.run(`filesystem:dep:k${String(i).padStart(4, "0")}:package.json:lodash:dependency`);
    }
    db.run("COMMIT");
    ins.finalize();
    const capped = reader.removedDependencies("lodash");
    expect(capped.truncated).toBe(true);
    expect(capped.rows).toHaveLength(DEPS_AUDIT_REMOVED_CAP - 1);
    expect(reader.removedDependencies("left_pad").rows).toEqual([]);
  });
});
