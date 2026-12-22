import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchDiagnosticsRpc } from "./diagnostics-rpc.ts";
import { makeCtxWithIndex, rmTmp, seedCoveredPr } from "./testing/diagnostics-rpc.test-helpers.ts";

describe("index.queryItems", () => {
  test("returns empty items list on empty db with default limit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-qi-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const r = await dispatchDiagnosticsRpc("index.queryItems", {}, ctx);
        expect(r.kind).toBe("hit");
        const v = (r as { value: { items: unknown[]; meta: { limit: number; total: number } } })
          .value;
        expect(v.items).toEqual([]);
        expect(v.meta.limit).toBe(50);
        expect(v.meta.total).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("honors services / types / limit / sinceMs / untilMs filters", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-qi2-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        db.run(
          `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
           VALUES ('i1', 'github', 'pr', 'pr-1', 'feature', 1000, 1000),
                  ('i2', 'slack', 'message', 'm-1', 'hello', 2000, 2000)`,
        );
        const r = await dispatchDiagnosticsRpc(
          "index.queryItems",
          {
            services: ["github"],
            types: ["pr"],
            limit: 10,
            sinceMs: 0,
            untilMs: 5000,
          },
          ctx,
        );
        expect(r.kind).toBe("hit");
        const v = (r as { value: { items: unknown[]; meta: { limit: number } } }).value;
        expect(v.items).toHaveLength(1);
        expect(v.meta.limit).toBe(10);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("clamps limit to 1000", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-qi3-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const r = await dispatchDiagnosticsRpc("index.queryItems", { limit: 5000 }, ctx);
        expect((r as { value: { meta: { limit: number } } }).value.meta.limit).toBe(1000);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("non-array services / types are ignored (treated as empty filter)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-qi4-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const r = await dispatchDiagnosticsRpc(
          "index.queryItems",
          { services: "github", types: 7 },
          ctx,
        );
        expect(r.kind).toBe("hit");
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("returns camelCase NimbusItem rows with indexPrimaryKey, never raw columns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-qi3-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        db.run(
          `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, metadata)
           VALUES ('github:run-1', 'github', 'ci_run', 'run-1', 'nightly build', 5000, 5000,
                   '{"mime_type":"application/json","size_bytes":42,"created_at":4000}')`,
        );
        const r = await dispatchDiagnosticsRpc("index.queryItems", {}, ctx);
        expect(r.kind).toBe("hit");
        const v = (r as { value: { items: Record<string, unknown>[] } }).value;
        const row = v.items[0];
        expect(row).toBeDefined();

        // The type survives — not coerced to "file".
        expect(row?.["itemType"]).toBe("ci_run");
        // Wire is camelCase NimbusItem, not the V3 column names.
        expect(row?.["name"]).toBe("nightly build");
        expect(row?.["id"]).toBe("run-1");
        expect(row?.["indexPrimaryKey"]).toBe("github:run-1");
        expect(row?.["modifiedAt"]).toBe(5000);
        // metadata JSON is unpacked by rowToItem.
        expect(row?.["mimeType"]).toBe("application/json");
        expect(row?.["sizeBytes"]).toBe(42);
        expect(row?.["createdAt"]).toBe(4000);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  // The `nimbus media allow-remote` consent preview reads `sizeBytes` off these rows. No media
  // source writes the `size_bytes` key `rowToItem` hydrates from, so before the derivation every
  // media artifact previewed as "size unknown". Each metadata literal below is the shape its
  // connector actually writes (filesystem-v2-sync.ts, google-drive-sync.ts, onedrive-sync.ts).
  test("derives sizeBytes for media sources from the key each connector writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-qi-size-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        db.run(
          `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, metadata)
           VALUES
             ('fs-1', 'filesystem', 'media_image', '/p/a.png', 'a.png', 4000, 4000,
              '{"path":"/p/a.png","sizeBytes":1234,"mimeType":"image/png","mediaKind":"image"}'),
             ('gd-1', 'google_drive', 'file', 'd1', 'b.png', 3000, 3000,
              '{"mimeType":"image/png","size":"390842"}'),
             ('od-1', 'onedrive', 'file', 'o1', 'c.png', 2000, 2000,
              '{"size":5678,"mimeType":"image/png"}'),
             ('gp-1', 'google_photos', 'photo', 'p1', 'd.jpg', 1000, 1000,
              '{"mimeType":"image/jpeg","mediaMetadata":{"width":"10","height":"10"}}')`,
        );
        const r = await dispatchDiagnosticsRpc("index.queryItems", {}, ctx);
        expect(r.kind).toBe("hit");
        const v = (r as { value: { items: Record<string, unknown>[] } }).value;
        const byKey = new Map(v.items.map((i) => [i["indexPrimaryKey"], i]));
        expect(byKey.get("fs-1")?.["sizeBytes"]).toBe(1234);
        expect(byKey.get("gd-1")?.["sizeBytes"]).toBe(390_842);
        expect(byKey.get("od-1")?.["sizeBytes"]).toBe(5678);
        // Google Photos records no byte count: unknown stays unknown, never estimated.
        expect(byKey.get("gp-1")?.["sizeBytes"]).toBeUndefined();
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("a hydrated size_bytes wins over the media-source derivation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-qi-size2-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        db.run(
          `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, metadata)
           VALUES ('od-2', 'onedrive', 'file', 'o2', 'e.png', 1000, 1000,
                   '{"size_bytes":42,"size":99}')`,
        );
        const r = await dispatchDiagnosticsRpc("index.queryItems", {}, ctx);
        const v = (r as { value: { items: Record<string, unknown>[] } }).value;
        expect(v.items[0]?.["sizeBytes"]).toBe(42);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("no response key is snake_case", async () => {
    // The structural gate. If queryItems ever regresses to returning raw
    // SELECT * rows, this fails regardless of how the regression is written.
    // Checked across ALL returned items (not just the first) — a single-row
    // fixture can't catch a regression scoped to a later row.
    // Scope: TOP-LEVEL item keys only. We deliberately do not descend into
    // `rawMeta` — it legitimately holds arbitrary connector-supplied keys
    // (e.g. raw API field names) which may contain underscores.
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-qi4-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        db.run(
          `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
           VALUES ('slack:m-1', 'slack', 'message', 'm-1', 'hello', 1000, 1000)`,
        );
        db.run(
          `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
           VALUES ('github:run-2', 'github', 'ci_run', 'run-2', 'nightly build', 2000, 2000)`,
        );
        const r = await dispatchDiagnosticsRpc("index.queryItems", {}, ctx);
        const v = (r as { value: { items: Record<string, unknown>[] } }).value;
        expect(v.items.length).toBeGreaterThan(1);
        for (const item of v.items) {
          const keys = Object.keys(item);
          expect(keys.length).toBeGreaterThan(0);
          expect(keys.filter((k) => k.includes("_"))).toEqual([]);
        }
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("--explain works on a plain --services-only query, not only negation ones", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-qi-neg6-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        db.run(
          `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
           VALUES ('github:i1', 'github', 'pr', 'i1', 'feature', 1000, 1000)`,
        );
        const r = await dispatchDiagnosticsRpc(
          "index.queryItems",
          { services: ["github"], explain: true },
          ctx,
        );
        expect(r.kind).toBe("hit");
        const v = (
          r as { value: { items: unknown[]; explain: { sql: string; params: unknown[] } } }
        ).value;
        expect(v.items).toHaveLength(1);
        expect(v.explain).toBeDefined();
        expect(v.explain.sql).toContain("FROM item");
        expect(v.explain.params).toContain("github");
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  // IMPORTANT 4 from the Task 3 review: the printed gap count must be scoped to the query's own
  // services filter, not the whole index — a github-scoped query must not report an uncovered
  // gitlab PR's exclusion as if it belonged to this answer.
  test("gaps are scoped to the query's own services filter, not index-global", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-qi-neg12-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        seedCoveredPr(db, "p1", ["src/a.ts"]); // github, covered — passes the probe
        db.run(
          `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
           VALUES ('gl-1', 'gitlab', 'pr', 'gl-1', 'gl-1', 0, 0)`, // gitlab, uncovered
        );
        const r = await dispatchDiagnosticsRpc(
          "index.queryItems",
          { notTouching: "tests/*", services: ["github"] },
          ctx,
        );
        const v = (r as { value: { gaps: { excludedNoCoverage: number } } }).value;
        // The gitlab PR must NOT be counted against a github-scoped answer.
        expect(v.gaps.excludedNoCoverage).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  // IMPORTANT 5 from the Task 3 review: the matching id set must not be bind-parameter bounded.
  // SQLite's per-statement bind-parameter ceiling is well under 100,000; before this fix, a
  // matching set at this scale threw instead of answering. This inserts tens of thousands of
  // covered, non-matching PRs (so all of them satisfy `--not-touching tests/*`) and confirms the
  // query still succeeds.
  test("a matching set of tens of thousands of ids does not hit a bind-parameter ceiling", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-qi-neg13-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const N = 70_000;
        const insertItemStmt = db.prepare(
          `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
           VALUES (?, 'github', 'pr', ?, ?, ?, ?)`,
        );
        const insertStateStmt = db.prepare(
          `INSERT INTO pr_files_state (item_id, fetched_at_ms, api_file_count, stored_count, truncated)
           VALUES (?, 0, 1, 1, 0)`,
        );
        const insertFileStmt = db.prepare(
          `INSERT INTO pr_changed_file (item_id, repo_full, path, status)
           VALUES (?, 'o/r', ?, 'modified')`,
        );
        try {
          db.transaction(() => {
            for (let i = 0; i < N; i++) {
              const id = `p${i}`;
              insertItemStmt.run(id, id, id, i, i);
              insertStateStmt.run(id);
              insertFileStmt.run(id, `src/file${i}.ts`);
            }
          })();
        } finally {
          insertItemStmt.finalize();
          insertStateStmt.finalize();
          insertFileStmt.finalize();
        }

        const r = await dispatchDiagnosticsRpc(
          "index.queryItems",
          { notTouching: "tests/*", limit: 1000 },
          ctx,
        );
        expect(r.kind).toBe("hit");
        const v = (r as { value: { items: unknown[]; meta: { total: number }; gaps: unknown } })
          .value;
        expect(v.items).toHaveLength(1000); // clamped to the requested limit, not the match count
        expect(v.meta.total).toBe(1000);
        expect(v.gaps).toBeDefined();
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  }, 30_000);
});
