import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { recordPrChangedFiles } from "./pr-changed-file-store.ts";
import {
  applyFileCap,
  MAX_FILES_PER_PR,
  runPrFilePass,
  selectPrFileCandidates,
} from "./pr-file-fetch.ts";
import { addPr, fakeCtx, GH_SCOPE, makeDb, row } from "./testing/pr-file-fetch.test-helpers.ts";

describe("selectPrFileCandidates", () => {
  test("returns PRs with no coverage row, newest first", () => {
    const db = makeDb();
    addPr(db, "p1", "o/r#1", 100);
    addPr(db, "p2", "o/r#2", 300);
    addPr(db, "p3", "o/r#3", 200);
    const got = selectPrFileCandidates(db, "github", 10, GH_SCOPE).map((c) => c.itemId);
    expect(got).toEqual(["p2", "p3", "p1"]);
    db.close();
  });

  test("a PR that already has coverage is not re-queued", () => {
    const db = makeDb();
    addPr(db, "p1", "o/r#1", 100);
    recordPrChangedFiles(db, {
      itemId: "p1",
      repoFull: "o/r",
      files: [row("a.ts")],
      apiFileCount: 1,
      truncated: false,
      nowMs: 1,
    });
    expect(selectPrFileCandidates(db, "github", 10, GH_SCOPE)).toEqual([]);
    db.close();
  });

  test("respects the limit", () => {
    const db = makeDb();
    addPr(db, "p1", "o/r#1", 100);
    addPr(db, "p2", "o/r#2", 200);
    expect(selectPrFileCandidates(db, "github", 1, GH_SCOPE)).toHaveLength(1);
    db.close();
  });

  test("does not return items of another service or another type", () => {
    const db = makeDb();
    db.exec(`INSERT INTO item VALUES ('g1','gitlab','pr','a/b!1', 100, 'https://github.com/x')`);
    db.exec(`INSERT INTO item VALUES ('i1','github','issue','o/r#9', 100, 'https://github.com/x')`);
    expect(selectPrFileCandidates(db, "github", 10, GH_SCOPE)).toEqual([]);
    db.close();
  });

  test("derives repoFull from the external id", () => {
    const db = makeDb();
    addPr(db, "p1", "o/r#42", 100);
    expect(selectPrFileCandidates(db, "github", 10, GH_SCOPE)[0]?.repoFull).toBe("o/r");
    db.close();
  });
});

describe("selectPrFileCandidates origin scope", () => {
  function addPrAt(db: Database, id: string, extId: string, url: string | null): void {
    db.query("INSERT INTO item VALUES (?, 'github', 'pr', ?, 100, ?)").run(id, extId, url);
  }

  test("keeps only rows on the scoped web origin; another instance and a NULL url are skipped", () => {
    const db = makeDb();
    addPrAt(db, "a", "o/old#1", "https://github.com/o/old/pull/1");
    addPrAt(db, "b", "o/new#2", "https://ghe.example.com/o/new/pull/2");
    addPrAt(db, "c", "o/lookalike#3", "https://ghe.example.com.evil.test/o/x/pull/3");
    addPrAt(db, "d", "o/nourl#4", null);
    const ghes = selectPrFileCandidates(db, "github", 10, { webOrigin: "https://ghe.example.com" });
    expect(ghes.map((c) => c.itemId)).toEqual(["b"]);
    const dotcom = selectPrFileCandidates(db, "github", 10, { webOrigin: "https://github.com" });
    expect(dotcom.map((c) => c.itemId)).toEqual(["a"]);
    db.close();
  });

  test("LIKE metacharacters in the origin match literally", () => {
    const db = makeDb();
    addPrAt(db, "a", "o/r#1", "https://ghe_example.com/o/r/pull/1");
    addPrAt(db, "b", "o/r#2", "https://gheXexample.com/o/r/pull/2");
    const got = selectPrFileCandidates(db, "github", 10, { webOrigin: "https://ghe_example.com" });
    expect(got.map((c) => c.itemId)).toEqual(["a"]);
    db.close();
  });

  test("the any-origin scope is refused for github and allowed for gitlab", () => {
    const db = makeDb();
    expect(() => selectPrFileCandidates(db, "github", 10, { anyOrigin: true })).toThrow(
      /requires a webOrigin/,
    );
    db.exec(`INSERT INTO item VALUES ('g1','gitlab','pr','a/b!1', 100, NULL)`);
    expect(selectPrFileCandidates(db, "gitlab", 10, { anyOrigin: true })).toHaveLength(1);
    db.close();
  });

  test("runPrFilePass never fetches a page for a row from another instance", async () => {
    const db = makeDb();
    addPrAt(db, "a", "o/old#1", "https://github.com/o/old/pull/1");
    addPrAt(db, "b", "o/new#2", "https://ghe.example.com/o/new/pull/2");
    const requested: string[] = [];
    await runPrFilePass(fakeCtx(db, []), {
      scope: { webOrigin: "https://ghe.example.com" },
      service: "github",
      nowMs: 1,
      fetchPage: (c) => {
        requested.push(c.repoFull);
        return Promise.resolve({ rows: [row("a.ts")], hasMore: false });
      },
    });
    expect(requested).toEqual(["o/new"]);
    db.close();
  });
});

describe("applyFileCap", () => {
  test("under the cap keeps everything and is not truncated", () => {
    const r = applyFileCap([row("a.ts"), row("b.ts")]);
    expect(r.kept).toHaveLength(2);
    expect(r.truncated).toBe(false);
  });

  test("exactly at the cap is NOT truncated", () => {
    const files = Array.from({ length: MAX_FILES_PER_PR }, (_, i) => row(`f${String(i)}.ts`));
    const r = applyFileCap(files);
    expect(r.kept).toHaveLength(MAX_FILES_PER_PR);
    expect(r.truncated).toBe(false);
  });

  test("over the cap truncates and flags it", () => {
    const files = Array.from({ length: MAX_FILES_PER_PR + 1 }, (_, i) => row(`f${String(i)}.ts`));
    const r = applyFileCap(files);
    expect(r.kept).toHaveLength(MAX_FILES_PER_PR);
    expect(r.truncated).toBe(true);
  });
});
