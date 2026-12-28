import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_NIMBUS_OWNERSHIP_TOML } from "../config/nimbus-toml.ts";
import { readEntityMetadata, upsertGraphEntityNamespaced } from "../graph/relationship-graph.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { runOwnershipPass } from "./ownership-pass.ts";
import { baseOpts, fakeSpawn, NOW, ROOT, seedLine } from "./testing/ownership-pass.test-helpers.ts";

describe("runOwnershipPass", () => {
  let d: Database;
  beforeEach(() => {
    d = new Database(":memory:");
    runIndexedSchemaMigrations(d, CURRENT_SCHEMA_VERSION);
  });

  test("bots are excluded from ownership", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    seedLine(d, "src/a.ts", 2, "bot@x.com", "dependabot[bot]", 0);
    await runOwnershipPass(d, baseOpts());
    const owners = (
      d
        .query(
          `SELECT DISTINCT p.external_id AS owner FROM graph_relation r
             JOIN graph_entity p ON p.id = r.from_id WHERE r.type = 'owns'`,
        )
        .all() as { owner: string }[]
    ).map((r) => r.owner);
    expect(owners).not.toContain("git:bot@x.com");
  });

  test("retires edges for a file whose blame is removed, and reaps its entity", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    await runOwnershipPass(d, baseOpts());
    d.run("DELETE FROM git_blame_line WHERE file_path = 'src/a.ts'");
    const s = await runOwnershipPass(d, baseOpts());
    const files = d
      .query("SELECT COUNT(*) AS n FROM graph_entity WHERE type = 'source_file'")
      .get() as { n: number };
    expect(files.n).toBe(0);
    expect(s.entitiesReaped).toBeGreaterThan(0);
  });

  // THE LOAD-BEARING REAPING TEST. A `source_file` that still carries a
  // `defined_in` edge from `syncCodeSymbolGraph` must SURVIVE, edge intact.
  test("does not reap an entity that still has a foreign edge", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    await runOwnershipPass(d, baseOpts());
    const fileRow = d
      .query("SELECT id FROM graph_entity WHERE type = 'source_file' LIMIT 1")
      .get() as { id: string };
    const symId = d.query("SELECT id FROM graph_entity LIMIT 1").get() as { id: string };
    d.run(
      "INSERT INTO graph_relation (from_id, to_id, type, weight, created_at) VALUES (?, ?, 'defined_in', 1, ?)",
      [symId.id, fileRow.id, NOW],
    );
    d.run("DELETE FROM git_blame_line WHERE file_path = 'src/a.ts'");
    await runOwnershipPass(d, baseOpts());
    const survived = d
      .query("SELECT COUNT(*) AS n FROM graph_entity WHERE id = ?")
      .get(fileRow.id) as {
      n: number;
    };
    expect(survived.n).toBe(1);
    const edge = d
      .query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'defined_in'")
      .get() as { n: number };
    expect(edge.n).toBe(1);
  });

  test("a second root with glob metacharacters in its path is untouched by the first root's reap", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    d.run(
      `INSERT INTO git_blame_line
         (repo_root, file_path, line_no, commit_sha, author_name, author_email, author_time_ms)
       VALUES ('/repo/we_ird%path', 'src/b.ts', 1, 'sha', 'B', 'b@x.com', ?)`,
      [NOW],
    );
    await runOwnershipPass(d, baseOpts({ roots: [ROOT, "/repo/we_ird%path"] }));
    d.run("DELETE FROM git_blame_line WHERE repo_root = ?", [ROOT]);
    await runOwnershipPass(d, baseOpts({ roots: [ROOT] }));
    const other = d
      .query("SELECT COUNT(*) AS n FROM graph_entity WHERE service = 'ownership:/repo/we_ird%path'")
      .get() as { n: number };
    expect(other.n).toBeGreaterThan(0);
  });

  // The service rollup re-upserts the SAME person entities, and
  // `upsertGraphEntity` writes `label = excluded.label` unconditionally — so a
  // rollup that passed the external id would silently downgrade every resolved
  // display name to `git:<email>` on any root that binds a service.
  test("the service rollup preserves the person label rather than overwriting it", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "Alice", 0);
    await runOwnershipPass(
      d,
      baseOpts({
        spawn: fakeSpawn("origin\n", "git@github.com:acme/api.git"),
        serviceRepoUrns: new Map([["checkout", ["github:acme/api"]]]),
      }),
    );
    const person = d
      .query("SELECT label FROM graph_entity WHERE type = 'person' AND external_id = ?")
      .get("git:a@x.com") as { label: string } | null;
    expect(person?.label).toBe("Alice");
  });

  // The widening hazard proved in the direction that actually bites: it is the
  // root whose path CONTAINS the metacharacters that supplies the pattern. Under
  // any `LIKE`-based scope, `/repo/a_b` also matches `/repo/axb` — `_` is a
  // single-character wildcard — so reaping `a_b` would silently destroy `axb`'s
  // graph while reporting success. The test above varies the OTHER root's path,
  // which cannot exercise this.
  test("reaping a root whose path holds SQL wildcards leaves a look-alike root intact", async () => {
    const weird = "/repo/a_b";
    const lookAlike = "/repo/axb";
    for (const [root, file] of [
      [weird, "src/w.ts"],
      [lookAlike, "src/l.ts"],
    ]) {
      d.run(
        `INSERT INTO git_blame_line
           (repo_root, file_path, line_no, commit_sha, author_name, author_email, author_time_ms)
         VALUES (?, ?, 1, 'sha', 'A', 'a@x.com', ?)`,
        [root ?? "", file ?? "", NOW],
      );
    }
    await runOwnershipPass(d, baseOpts({ roots: [weird, lookAlike] }));
    d.run("DELETE FROM git_blame_line WHERE repo_root = ?", [weird]);
    await runOwnershipPass(d, baseOpts({ roots: [weird] }));

    const survivors = d
      .query("SELECT COUNT(*) AS n FROM graph_entity WHERE service = ?")
      .get(`ownership:${lookAlike}`) as { n: number };
    expect(survivors.n).toBeGreaterThan(0);
    // Guards against a vacuous pass: the targeted root really was reaped.
    const reaped = d
      .query("SELECT COUNT(*) AS n FROM graph_entity WHERE service = ?")
      .get(`ownership:${weird}`) as { n: number };
    expect(reaped.n).toBe(0);
  });

  // `collectFileScopeForRoot` RESETS the temp table before repopulating it. Drop
  // that reset and root B's file-scoped clear still holds root A's file ids, so
  // it deletes A's FRESHLY RE-EMITTED `owns` edges — and because A's files keep
  // their `contains` edge, the degree-0 reap never notices the loss. Only a
  // second pass over TWO roots reaches it: the scope table has to already be
  // populated for the leak to exist.
  test("a multi-root pass does not let one root's file scope leak into the next", async () => {
    const rootA = "/repo/a";
    const rootB = "/repo/b";
    for (const [root, file] of [
      [rootA, "src/a.ts"],
      [rootB, "src/b.ts"],
    ]) {
      d.run(
        `INSERT INTO git_blame_line
           (repo_root, file_path, line_no, commit_sha, author_name, author_email, author_time_ms)
         VALUES (?, ?, 1, 'sha', 'A', 'a@x.com', ?)`,
        [root ?? "", file ?? "", NOW],
      );
    }
    const fileOwns = (): number =>
      (
        d
          .query(
            `SELECT COUNT(*) AS n FROM graph_relation r
               JOIN graph_entity f ON f.id = r.to_id
              WHERE r.type = 'owns' AND f.type = 'source_file'`,
          )
          .get() as { n: number }
      ).n;

    await runOwnershipPass(d, baseOpts({ roots: [rootA, rootB] }));
    const first = fileOwns();
    expect(first).toBe(2);

    await runOwnershipPass(d, baseOpts({ roots: [rootA, rootB] }));
    expect(fileOwns()).toBe(first);

    // Root A specifically — it is the one whose edges a stale scope would eat,
    // because it is re-emitted before root B's clear runs.
    const aEdge = d
      .query(
        `SELECT COUNT(*) AS n FROM graph_relation r
           JOIN graph_entity f ON f.id = r.to_id
          WHERE r.type = 'owns' AND f.type = 'source_file' AND f.external_id = ?`,
      )
      .get(`file:${rootA}:src/a.ts`) as { n: number };
    expect(aEdge.n).toBe(1);
  });

  // `syncCodeSymbolGraph` builds the BYTE-IDENTICAL `file:<root>:<path>` external
  // id, and overwrites `service` unconditionally — so it silently takes over the
  // row. If file scope were read from that column, the takeover would put the
  // file out of scope and strand its `owns` edge with no blame behind it. File
  // scope therefore comes from our own `contains` edges.
  test("a code-symbol sync taking over the source_file row does not strand an owns edge", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    await runOwnershipPass(d, baseOpts());

    // Exactly what `graph/graph-populator.ts`'s `syncCodeSymbolGraph` writes: same
    // id, "filesystem", its own ("symbols") namespace cleared to `{}`.
    upsertGraphEntityNamespaced(d, {
      type: "source_file",
      externalId: `file:${ROOT}:src/a.ts`,
      label: "src/a.ts",
      service: "filesystem",
      writer: "symbols",
      metadata: {},
    });

    d.run("DELETE FROM git_blame_line WHERE file_path = 'src/a.ts'");
    await runOwnershipPass(d, baseOpts());

    const stale = d
      .query(
        `SELECT COUNT(*) AS n FROM graph_relation r
           JOIN graph_entity f ON f.id = r.to_id
          WHERE r.type = 'owns' AND f.type = 'source_file'`,
      )
      .get() as { n: number };
    expect(stale.n).toBe(0);
  });

  // With ONE top-level directory the repo-root node is reached from a single
  // child, so an upsert-based structural parent write happens to be harmless.
  // With two, the second child's structural write lands after the root's own
  // authoritative write and NULLs the metadata that feeds the service rollup.
  test("the repo-root directory keeps its metadata with two top-level directories", async () => {
    seedLine(d, "a/b.ts", 1, "a@x.com", "A", 0);
    seedLine(d, "c/d.ts", 1, "a@x.com", "A", 0);
    await runOwnershipPass(d, baseOpts());

    const row = d
      .query("SELECT metadata FROM graph_entity WHERE type = 'directory' AND external_id = ?")
      .get(`dir:${ROOT}:`) as { metadata: string | null } | null;
    expect(row?.metadata).not.toBeNull();
    const meta = readEntityMetadata(row?.metadata ?? null, "ownership") as {
      totalWeightedLines: number;
    } | null;
    expect(meta?.totalWeightedLines).toBeCloseTo(2, 6);
  });

  // Rollups must sum weighted line TOTALS and divide ONCE. Averaging per-file
  // shares would give a 1-line file the same vote as a 10-line one.
  test("a directory rollup weights by line TOTALS, not by per-file shares", async () => {
    for (let i = 1; i <= 10; i += 1) seedLine(d, "d/big.ts", i, "a@x.com", "A", 0);
    seedLine(d, "d/small.ts", 1, "b@x.com", "B", 0);
    await runOwnershipPass(d, baseOpts());

    const row = d
      .query(
        `SELECT r.weight AS weight FROM graph_relation r
           JOIN graph_entity p   ON p.id   = r.from_id
           JOIN graph_entity dir ON dir.id = r.to_id
          WHERE r.type = 'owns' AND dir.type = 'directory'
            AND dir.external_id = ? AND p.external_id = ?`,
      )
      .get(`dir:${ROOT}:d`, "git:a@x.com") as { weight: number } | null;
    expect(row?.weight).toBeCloseTo(10 / 11, 6);
    // One equal vote per file — the averaging defect — would give exactly 0.5.
    expect(row?.weight).not.toBeCloseTo(0.5, 2);
  });

  // Every root clears destructively BEFORE re-emitting, so a throw in between
  // would otherwise autocommit the deletions and leave the graph worse than it
  // was before the pass started.
  test("a mid-pass failure rolls back, leaving the previous graph intact", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    await runOwnershipPass(d, baseOpts());
    const countOwns = (): number =>
      (
        d.query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'owns'").get() as {
          n: number;
        }
      ).n;
    const before = countOwns();
    expect(before).toBeGreaterThan(0);

    // Abort the instant the pass re-emits an `owns` edge — by which point its
    // destructive clear has already run.
    d.run(
      `CREATE TRIGGER boom BEFORE INSERT ON graph_relation
         WHEN NEW.type = 'owns' BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    await expect(runOwnershipPass(d, baseOpts())).rejects.toThrow();
    d.run("DROP TRIGGER boom");

    expect(countOwns()).toBe(before);
  });

  test("ignored paths are excluded and counted", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    seedLine(d, "package-lock.json", 1, "b@x.com", "B", 0);
    const s = await runOwnershipPass(
      d,
      baseOpts({
        config: { ...DEFAULT_NIMBUS_OWNERSHIP_TOML, ignoreGlobs: ["**/package-lock.json"] },
      }),
    );
    expect(s.filesExcluded).toBe(1);
    const labels = (
      d.query("SELECT label FROM graph_entity WHERE type = 'source_file'").all() as {
        label: string;
      }[]
    ).map((r) => r.label);
    expect(labels).not.toContain("package-lock.json");
  });

  test("a service entity carries the same owner-count metadata as a file", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 1);
    seedLine(d, "src/a.ts", 2, "b@x.com", "B", 1);
    await runOwnershipPass(
      d,
      baseOpts({
        spawn: fakeSpawn("origin\n", "git@github.com:acme/alpha.git"),
        serviceRepoUrns: new Map([["checkout", ["github:acme/alpha"]]]),
      }),
    );

    const row = d
      .query("SELECT metadata FROM graph_entity WHERE type = 'service' AND external_id = ?")
      .get("service:checkout") as { metadata: string | null } | null;
    expect(row).not.toBeNull();
    const meta = readEntityMetadata(row?.metadata ?? null, "ownership") ?? {};
    expect(meta["ownerCount"]).toBe(2);
    expect(meta["ownersAboveFloor"]).toBe(2);
    expect(meta["truncated"]).toBe(false);
    expect(typeof meta["totalWeightedLines"]).toBe("number");
  });
});
