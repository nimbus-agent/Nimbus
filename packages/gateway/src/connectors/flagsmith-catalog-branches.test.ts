// Flagsmith catalog pass, driven through its injected `get`: sparse segment rows, multi-page reads
// and the page cap — the defensive edges the sync-level suite does not reach.
import { describe, expect, test } from "bun:test";

import type { FetchOutcome } from "./_lib/fetch-outcome.ts";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import { FLAGSMITH_SEGMENT_MAX_PAGES, runFlagsmithCatalogPass } from "./flagsmith-catalog.ts";

const ok = (parsed: unknown): FetchOutcome => ({ kind: "ok", parsed, bytes: 10 });

type Item = { id: string; title: string; modifiedAt: number; meta: Record<string, unknown> };

function harness() {
  const db = createMemoryIndexDb();
  const ctx = syncTestContext(db, EMPTY_NIMBUS_VAULT, "flagsmith");
  const paths: string[] = [];
  const run = (segmentPage: (page: number) => FetchOutcome) =>
    runFlagsmithCatalogPass(ctx, {
      get: async (path: string) => {
        paths.push(path);
        const page = Number(new URL(path, "https://x.invalid").searchParams.get("page"));
        return segmentPage(page);
      },
      project: { id: 1, name: "Shop" },
      environments: [{ id: 5, name: "Production", description: null }],
      environmentsComplete: true,
    });
  const rows = (type: string): Item[] =>
    (
      db
        .query(
          "SELECT external_id, title, modified_at, metadata FROM item WHERE service = 'flagsmith' AND type = ? ORDER BY 1",
        )
        .all(type) as {
        external_id: string;
        title: string;
        modified_at: number;
        metadata: string;
      }[]
    ).map((r) => ({
      id: r.external_id,
      title: r.title,
      modifiedAt: r.modified_at,
      meta: JSON.parse(r.metadata) as Record<string, unknown>,
    }));
  return { run, rows, paths };
}

describe("flagsmith catalog pass — segment rows", () => {
  test("a segment with only an id is named by its id, with no rules and the run's time", async () => {
    const h = harness();
    const before = Date.now();
    await h.run(() =>
      ok({
        results: [
          { id: 3 },
          { id: 4, name: "Beta", created_at: "2026-01-02T00:00:00Z", rules: "x" },
          { id: 6, updated_at: "not a date", created_at: "also not" },
        ],
        next: null,
      }),
    );
    const [three, four, six] = h.rows("segment");
    expect(three).toMatchObject({
      id: "1:3",
      title: "3",
      meta: { name: "3", description: null, rule_count: 0, created_at: null, updated_at: null },
    });
    expect(three?.modifiedAt).toBeGreaterThanOrEqual(before);
    expect(four).toMatchObject({
      title: "Beta",
      modifiedAt: Date.parse("2026-01-02T00:00:00Z"),
      meta: { rule_count: 0, created_at: Date.parse("2026-01-02T00:00:00Z") },
    });
    // Unparseable timestamps read as absent.
    expect(six?.meta).toMatchObject({ created_at: null, updated_at: null });
    expect(six?.modifiedAt).toBeGreaterThanOrEqual(before);
  });

  test("non-object results and results without a numeric id are skipped", async () => {
    const h = harness();
    const r = await h.run(() =>
      ok({ results: ["text", null, { name: "no id" }, { id: "7" }, { id: 8 }], next: null }),
    );
    expect(h.rows("segment").map((x) => x.id)).toEqual(["1:8"]);
    // One environment plus the one valid segment.
    expect(r.upserted).toBe(2);
  });
});

describe("flagsmith catalog pass — segment pages", () => {
  test("a non-null next reads the following page, then prunes what is gone", async () => {
    const h = harness();
    await h.run(() => ok({ results: [{ id: 1 }, { id: 99 }], next: null }));
    const r = await h.run((page) =>
      page === 1
        ? ok({ results: [{ id: 1 }], next: "page-2" })
        : ok({ results: [{ id: 2 }], next: null }),
    );
    expect(
      h.paths.slice(1).map((p) => new URL(p, "https://x.invalid").searchParams.get("page")),
    ).toEqual(["1", "2"]);
    expect(h.rows("segment").map((x) => x.id)).toEqual(["1:1", "1:2"]);
    expect(r.deleted).toBe(1);
  });

  test("a next on every page stops at the page cap and prunes no segment", async () => {
    const h = harness();
    await h.run(() => ok({ results: [{ id: 99 }], next: null }));
    const r = await h.run((page) => ok({ results: [{ id: 100 + page }], next: "more" }));
    expect(h.paths).toHaveLength(1 + FLAGSMITH_SEGMENT_MAX_PAGES);
    expect(h.rows("segment").map((x) => x.id)).toContain("1:99");
    expect(h.rows("segment")).toHaveLength(1 + FLAGSMITH_SEGMENT_MAX_PAGES);
    expect(r.deleted).toBe(0);
    expect(r.bytes).toBe(10 * FLAGSMITH_SEGMENT_MAX_PAGES);
  });
});
