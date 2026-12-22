import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import { DEFAULT_NIMBUS_OWNERSHIP_TOML } from "../config/nimbus-toml.ts";
import { readEntityMetadata } from "../graph/relationship-graph.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { directoryAncestors, rankOwners, runOwnershipPass } from "./ownership-pass.ts";
import { baseOpts, seedLine } from "./testing/ownership-pass.test-helpers.ts";

describe("directoryAncestors", () => {
  test("lists every ancestor including the repo root, nearest first", () => {
    expect(directoryAncestors("packages/gateway/src/index.ts")).toEqual([
      "packages/gateway/src",
      "packages/gateway",
      "packages",
      "",
    ]);
  });

  test("a top-level file has only the repo root as ancestor", () => {
    expect(directoryAncestors("README.md")).toEqual([""]);
  });
});

describe("rankOwners", () => {
  test("computes share from weighted totals and sorts descending", () => {
    const out = rankOwners(
      new Map([
        ["a", 3],
        ["b", 1],
      ]),
      0,
      10,
    );
    expect(out.totalWeight).toBeCloseTo(4, 10);
    expect(out.emitted[0]).toEqual({ externalId: "a", share: 0.75 });
    expect(out.emitted[1]).toEqual({ externalId: "b", share: 0.25 });
  });

  test("drops owners below minShare but still counts them in totalOwners", () => {
    const out = rankOwners(
      new Map([
        ["a", 96],
        ["b", 2],
        ["c", 2],
      ]),
      0.05,
      10,
    );
    expect(out.emitted.map((e) => e.externalId)).toEqual(["a"]);
    expect(out.totalOwners).toBe(3);
  });

  test("caps at maxOwners while reporting the true count", () => {
    const m = new Map<string, number>();
    for (let i = 0; i < 11; i += 1) m.set(`p${String(i)}`, 10);
    const out = rankOwners(m, 0, 10);
    expect(out.emitted).toHaveLength(10);
    expect(out.totalOwners).toBe(11);
  });

  test("breaks ties by external id ascending, deterministically", () => {
    const out = rankOwners(
      new Map([
        ["zzz", 5],
        ["aaa", 5],
        ["mmm", 5],
      ]),
      0,
      2,
    );
    expect(out.emitted.map((e) => e.externalId)).toEqual(["aaa", "mmm"]);
  });

  test("a zero total weight emits nothing rather than dividing by zero", () => {
    const out = rankOwners(new Map([["a", 0]]), 0, 10);
    expect(out.emitted).toEqual([]);
    expect(Number.isNaN(out.totalWeight)).toBe(false);
  });

  test("truncated reflects the CAP alone — thresholded-out owners are not truncation", () => {
    // 23 owners, only 3 clear the 5% floor, cap of 10 never binds.
    const m = new Map<string, number>();
    m.set("a", 40);
    m.set("b", 30);
    m.set("c", 20);
    for (let i = 0; i < 20; i += 1) m.set(`tiny${String(i).padStart(2, "0")}`, 0.5);
    const out = rankOwners(m, 0.05, 10);

    expect(out.totalOwners).toBe(23);
    expect(out.aboveFloor).toBe(3);
    expect(out.emitted).toHaveLength(3);
    // The whole point: nothing was capped, so nothing was truncated.
    expect(out.emitted.length < out.aboveFloor).toBe(false);
  });

  test("aboveFloor counts survivors of the floor, before the cap", () => {
    const m = new Map<string, number>();
    for (let i = 0; i < 14; i += 1) m.set(`p${String(i).padStart(2, "0")}`, 10);
    const out = rankOwners(m, 0.05, 10);

    expect(out.totalOwners).toBe(14);
    expect(out.aboveFloor).toBe(14);
    expect(out.emitted).toHaveLength(10);
    expect(out.emitted.length < out.aboveFloor).toBe(true);
  });

  test("a cap exactly equal to aboveFloor does not count as truncation", () => {
    const m = new Map<string, number>();
    for (let i = 0; i < 10; i += 1) m.set(`p${String(i)}`, 10);
    const out = rankOwners(m, 0.05, 10);

    expect(out.aboveFloor).toBe(10);
    expect(out.emitted).toHaveLength(10);
    expect(out.emitted.length < out.aboveFloor).toBe(false);
  });

  test("an all-zero weight map reports zero aboveFloor without dividing by zero", () => {
    const out = rankOwners(new Map([["a", 0]]), 0.05, 10);
    expect(out.totalWeight).toBe(0);
    expect(out.aboveFloor).toBe(0);
    expect(out.emitted).toHaveLength(0);
  });
});

describe("runOwnershipPass", () => {
  let d: Database;
  beforeEach(() => {
    d = new Database(":memory:");
    runIndexedSchemaMigrations(d, CURRENT_SCHEMA_VERSION);
  });

  test("zero roots is a no-op that RECORDS roots_total = 0", async () => {
    const s = await runOwnershipPass(d, baseOpts({ roots: [] }));
    expect(s.rootsTotal).toBe(0);
    const row = d.query("SELECT roots_total FROM ownership_pass_state WHERE id = 1").get() as {
      roots_total: number;
    } | null;
    expect(row?.roots_total).toBe(0);
  });

  test("emits person -> source_file owns edges with share as weight", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    seedLine(d, "src/a.ts", 2, "a@x.com", "A", 0);
    seedLine(d, "src/a.ts", 3, "b@x.com", "B", 0);
    await runOwnershipPass(d, baseOpts());
    const rows = d
      .query(
        `SELECT p.external_id AS owner, r.weight AS weight
           FROM graph_relation r
           JOIN graph_entity p ON p.id = r.from_id
           JOIN graph_entity f ON f.id = r.to_id
          WHERE r.type = 'owns' AND f.type = 'source_file'
          ORDER BY r.weight DESC`,
      )
      .all() as { owner: string; weight: number }[];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.owner).toBe("git:a@x.com");
    expect(rows[0]?.weight).toBeCloseTo(2 / 3, 6);
  });

  test("emits directory rollup and contains edges", async () => {
    seedLine(d, "packages/app/src/a.ts", 1, "a@x.com", "A", 0);
    await runOwnershipPass(d, baseOpts());
    const dirs = (
      d.query("SELECT label FROM graph_entity WHERE type = 'directory' ORDER BY label").all() as {
        label: string;
      }[]
    ).map((r) => r.label);
    expect(dirs).toContain("packages/app/src");
    expect(dirs).toContain("packages");
    const contains = d
      .query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'contains'")
      .get() as {
      n: number;
    };
    expect(contains.n).toBeGreaterThan(0);
  });

  test("records ownerCount and truncated on the file entity", async () => {
    for (let i = 0; i < 12; i += 1) {
      seedLine(d, "src/a.ts", i + 1, `p${String(i)}@x.com`, `P${String(i)}`, 0);
    }
    await runOwnershipPass(
      d,
      baseOpts({ config: { ...DEFAULT_NIMBUS_OWNERSHIP_TOML, ignoreGlobs: [], minShare: 0 } }),
    );
    const row = d
      .query("SELECT metadata FROM graph_entity WHERE type = 'source_file' LIMIT 1")
      .get() as { metadata: string | null };
    const meta = readEntityMetadata(row.metadata, "ownership") as {
      ownerCount: number;
      truncated: boolean;
    } | null;
    expect(meta?.ownerCount).toBe(12);
    expect(meta?.truncated).toBe(true);
  });

  // Distinguishes the two possible `truncated` formulas: floor-excluded owners
  // (20 tiny contributors below the 5% `minShare`) push `ownerCount` to 23 while
  // only 3 owners clear the floor — well under the default cap of 10, so the cap
  // never binds. A `totalOwners`-relative formula reports `truncated: true` here
  // (23 owners, only 3 emitted); the cap-relative formula correctly reports
  // `false`, since nothing was dropped by `max_owners_per_path`.
  test("truncated stays false on the file entity when the floor — not the cap — excludes owners", async () => {
    let lineNo = 1;
    const majors: [string, number][] = [
      ["a@x.com", 40],
      ["b@x.com", 30],
      ["c@x.com", 20],
    ];
    for (const [email, count] of majors) {
      for (let i = 0; i < count; i += 1) {
        seedLine(d, "src/a.ts", lineNo, email, email, 0);
        lineNo += 1;
      }
    }
    for (let i = 0; i < 20; i += 1) {
      seedLine(d, "src/a.ts", lineNo, `tiny${String(i).padStart(2, "0")}@x.com`, "tiny", 0);
      lineNo += 1;
    }
    await runOwnershipPass(
      d,
      baseOpts({ config: { ...DEFAULT_NIMBUS_OWNERSHIP_TOML, ignoreGlobs: [] } }),
    );
    const row = d
      .query("SELECT metadata FROM graph_entity WHERE type = 'source_file' LIMIT 1")
      .get() as { metadata: string | null };
    const meta = readEntityMetadata(row.metadata, "ownership") as {
      ownerCount: number;
      ownersAboveFloor: number;
      truncated: boolean;
    } | null;
    expect(meta?.ownerCount).toBe(23);
    expect(meta?.ownersAboveFloor).toBe(3);
    expect(meta?.truncated).toBe(false);
  });

  test("is idempotent — running twice yields the same edge count", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    await runOwnershipPass(d, baseOpts());
    const first = d.query("SELECT COUNT(*) AS n FROM graph_relation").get() as { n: number };
    await runOwnershipPass(d, baseOpts());
    const second = d.query("SELECT COUNT(*) AS n FROM graph_relation").get() as { n: number };
    expect(second.n).toBe(first.n);
  });
});
