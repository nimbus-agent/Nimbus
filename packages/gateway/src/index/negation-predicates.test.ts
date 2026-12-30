import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  buildNoDownstreamIncidentSql,
  buildNotTouchingSql,
  countNoDownstreamIncidentExclusions,
  countNotTouchingExclusions,
  probeCorrelatesWith,
  probePrFileCoverage,
  probeReviewed,
} from "./negation-predicates.ts";
import {
  insertGraphEntity,
  insertGraphRelation,
  makeDb,
  runIds,
} from "./testing/negation-predicates.test-helpers.ts";

const insertItem = (db: Database, id: string, type: string): void => {
  db.query(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
     VALUES (?1, 'test', ?2, ?1, ?1, 0, 0)`,
  ).run(id, type);
};

const seedCoveredPr = (
  db: Database,
  id: string,
  paths: readonly string[],
  status = "added",
): void => {
  insertItem(db, id, "pr");
  db.query(
    `INSERT INTO pr_files_state (item_id, fetched_at_ms, api_file_count, stored_count, truncated)
     VALUES (?1, 0, ?2, ?2, 0)`,
  ).run(id, paths.length);
  const insertFile = db.query(
    `INSERT INTO pr_changed_file (item_id, repo_full, path, status) VALUES (?1, 'test/repo', ?2, ?3)`,
  );
  for (const path of paths) {
    insertFile.run(id, path, status);
  }
};

const seedUncoveredPr = (db: Database, id: string): void => {
  insertItem(db, id, "pr");
};

const seedTruncatedPr = (db: Database, id: string, paths: readonly string[]): void => {
  insertItem(db, id, "pr");
  db.query(
    `INSERT INTO pr_files_state (item_id, fetched_at_ms, api_file_count, stored_count, truncated)
     VALUES (?1, 0, ?2, ?2, 1)`,
  ).run(id, paths.length);
  const insertFile = db.query(
    `INSERT INTO pr_changed_file (item_id, repo_full, path, status) VALUES (?1, 'test/repo', ?2, 'added')`,
  );
  for (const path of paths) {
    insertFile.run(id, path);
  }
};

const seedDeploymentWithIncident = (db: Database, id: string): void => {
  insertItem(db, id, "deployment");
  const deploymentEntityId = insertGraphEntity(db, "deployment", id, id);
  const incidentEntityId = insertGraphEntity(db, "incident", `inc-${id}`, `inc-${id}`);
  insertGraphRelation(db, deploymentEntityId, incidentEntityId, "correlates_with", 0);
};

const seedDeploymentWithoutIncident = (db: Database, id: string): void => {
  insertItem(db, id, "deployment");
  insertGraphEntity(db, "deployment", id, id);
};

/** No `graph_entity` row at all — distinct from `seedDeploymentWithoutIncident`, which HAS one. */
const seedDeploymentNoGraphEntity = (db: Database, id: string): void => {
  insertItem(db, id, "deployment");
};

/**
 * An incident item whose OWN graph_entity is deliberately given the SAME external_id text as an
 * unrelated deployment's id. `graph_entity` only enforces `UNIQUE(type, external_id)`, never
 * `UNIQUE(external_id)` alone, so this collision is legal data — it is exactly what
 * `AND e.type = 'deployment'` on the bridge join exists to disambiguate. This is a constructed
 * edge case to make removing that filter observably wrong; it is not a claim that the real
 * populator ever produces this collision unprompted (an incident's own external_id is its own
 * item id, and the `item` table's PRIMARY KEY already keeps that distinct from every deployment's).
 */
const seedIncidentEntityCollidingWithId = (
  db: Database,
  incidentItemId: string,
  collidingExternalId: string,
): void => {
  insertItem(db, incidentItemId, "incident");
  insertGraphEntity(db, "incident", collidingExternalId, incidentItemId);
};

const seedDeploymentWithUnrelatedEdge = (db: Database, id: string): void => {
  insertItem(db, id, "deployment");
  const deploymentEntityId = insertGraphEntity(db, "deployment", id, id);
  const otherEntityId = insertGraphEntity(db, "incident", `other-${id}`, `other-${id}`);
  insertGraphRelation(db, deploymentEntityId, otherEntityId, "triggers", 0);
};

describe("substrate probes", () => {
  test("probePrFileCoverage fails on an empty coverage table", () => {
    const db = makeDb();
    const p = probePrFileCoverage(db);
    expect(p.passed).toBe(false);
    expect(p.rowCount).toBe(0);
    expect(p.probeSql).toContain("pr_files_state");
    db.close();
  });

  test("probePrFileCoverage passes once one PR is covered", () => {
    const db = makeDb();
    seedCoveredPr(db, "p1", ["src/a.ts"]);
    expect(probePrFileCoverage(db).passed).toBe(true);
    db.close();
  });

  test("probeReviewed and probeCorrelatesWith fail on an empty graph", () => {
    const db = makeDb();
    expect(probeReviewed(db).passed).toBe(false);
    expect(probeCorrelatesWith(db).passed).toBe(false);
    db.close();
  });
});

describe("buildNotTouchingSql", () => {
  test("excludes a PR that touches the glob", () => {
    const db = makeDb();
    seedCoveredPr(db, "p1", ["tests/a.ts"]);
    seedCoveredPr(db, "p2", ["src/a.ts"]);
    expect(runIds(db, buildNotTouchingSql("tests/*"))).toEqual(["p2"]);
    db.close();
  });

  test("a PR with NO coverage row is excluded, not returned", () => {
    const db = makeDb();
    seedCoveredPr(db, "p1", ["src/a.ts"]);
    seedUncoveredPr(db, "p2");
    expect(runIds(db, buildNotTouchingSql("tests/*"))).toEqual(["p1"]);
    expect(countNotTouchingExclusions(db)).toEqual({
      excludedNoCoverage: 1,
      excludedTruncated: 0,
    });
    db.close();
  });

  test("a TRUNCATED PR is excluded on the same footing as an uncovered one", () => {
    const db = makeDb();
    seedTruncatedPr(db, "p1", ["src/a.ts"]);
    expect(runIds(db, buildNotTouchingSql("tests/*"))).toEqual([]);
    expect(countNotTouchingExclusions(db)).toEqual({
      excludedNoCoverage: 0,
      excludedTruncated: 1,
    });
    db.close();
  });

  test("matching is case-sensitive - Tests/ does not answer a tests/ question", () => {
    const db = makeDb();
    seedCoveredPr(db, "p1", ["Tests/a.ts"]);
    expect(runIds(db, buildNotTouchingSql("tests/*"))).toEqual(["p1"]);
    db.close();
  });

  test("an underscore in the pattern is literal, not a wildcard", () => {
    const db = makeDb();
    seedCoveredPr(db, "p1", ["src/myXfile.ts"]);
    expect(runIds(db, buildNotTouchingSql("src/my_file.ts"))).toEqual(["p1"]);
    db.close();
  });

  test("a PR that DELETED a matching file still counts as touching it", () => {
    const db = makeDb();
    seedCoveredPr(db, "p1", ["tests/gone.ts"], "removed");
    expect(runIds(db, buildNotTouchingSql("tests/*"))).toEqual([]);
    db.close();
  });
});

// The graph_entity BRIDGE is the highest-consequence join in this plan, and a wrong one fails
// SILENTLY, but the direction measured by the Step-5 red-prove is under-inclusion, not
// over-inclusion: the bridge is an INNER JOIN in the main query, so a broken join (e.g.
// `e.id = i.id` instead of `e.external_id = i.id`) empties that join entirely, and the predicate
// returns NOTHING rather than returning every deployment as "clean". That is the safer of the two
// directions, but it is still silent: an empty result from a broken join is indistinguishable from
// an empty result that is a real finding (every deployment genuinely has downstream coverage), and
// no probe catches it — `probeCorrelatesWith` passes on a populated graph whether or not the
// bridge actually joins to it. These tests exist to make a wrong join loud anyway.
describe("buildNoDownstreamIncidentSql", () => {
  test("a deployment WITH a correlates_with edge is excluded", () => {
    const db = makeDb();
    seedDeploymentWithIncident(db, "d1");
    expect(runIds(db, buildNoDownstreamIncidentSql())).toEqual([]);
    db.close();
  });

  test("a deployment with no edge is returned", () => {
    const db = makeDb();
    seedDeploymentWithoutIncident(db, "d2");
    expect(runIds(db, buildNoDownstreamIncidentSql())).toEqual(["d2"]);
    db.close();
  });

  test("an incident entity colliding with a deployment's id does not corrupt its inclusion", () => {
    const db = makeDb();
    seedDeploymentWithoutIncident(db, "d3");
    seedIncidentEntityCollidingWithId(db, "i1", "d3");
    expect(runIds(db, buildNoDownstreamIncidentSql())).toEqual(["d3"]);
    db.close();
  });

  // Phase 10 IC2: correlates_with now also points at error issues and data-quality tests. Those do not
  // page anyone, so a deployment followed only by one of them still has no downstream INCIDENT.
  test("a deployment correlated only to an error issue or a data-quality test is still returned", () => {
    for (const [i, type] of ["error_issue", "data_quality_test"].entries()) {
      const db = makeDb();
      const id = `dq${String(i)}`;
      insertItem(db, id, "deployment");
      const dep = insertGraphEntity(db, "deployment", id, id);
      insertGraphRelation(
        db,
        dep,
        insertGraphEntity(db, type, `x-${id}`, "x"),
        "correlates_with",
        0,
      );
      expect(runIds(db, buildNoDownstreamIncidentSql())).toEqual([id]);
      db.close();
    }
  });

  test("a deployment correlated to an alert is excluded", () => {
    const db = makeDb();
    insertItem(db, "da", "deployment");
    const dep = insertGraphEntity(db, "deployment", "da", "da");
    insertGraphRelation(db, dep, insertGraphEntity(db, "alert", "al", "al"), "correlates_with", 0);
    expect(runIds(db, buildNoDownstreamIncidentSql())).toEqual([]);
    db.close();
  });

  /** A deployment followed by one alert item. */
  const followedBy = (service: string, metadata: string | null): string[] => {
    const db = makeDb();
    insertItem(db, "da", "deployment");
    insertItem(db, "al", "alert");
    db.query("UPDATE item SET service = ?1, metadata = ?2 WHERE id = 'al'").run(service, metadata);
    const dep = insertGraphEntity(db, "deployment", "da", "da");
    insertGraphRelation(db, dep, insertGraphEntity(db, "alert", "al", "al"), "correlates_with", 0);
    const ids = runIds(db, buildNoDownstreamIncidentSql());
    db.close();
    return ids;
  };

  test("a monitoring alert counts only when it is severe and not muted", () => {
    const alert = (severity: string, muted: string): string[] =>
      followedBy("prometheus", JSON.stringify({ severity, muted }));
    for (const severity of ["critical", "page", "Critical", "P1"]) {
      expect(alert(severity, "no")).toEqual([]);
      expect(alert(severity, "unknown")).toEqual([]);
      expect(alert(severity, "yes")).toEqual(["da"]);
    }
    for (const severity of ["warning", "info", "P2", ""])
      expect(alert(severity, "no")).toEqual(["da"]);
  });

  test("a CloudWatch alarm has no severity: it counts unless it is muted", () => {
    const alarm = (muted: string) =>
      followedBy("cloudwatch", JSON.stringify({ severity: "", muted }));
    expect(alarm("no")).toEqual([]);
    expect(alarm("unknown")).toEqual([]);
    expect(alarm("yes")).toEqual(["da"]);
    expect(followedBy("cloudwatch", "{not json")).toEqual([]);
  });

  test("an alert of any other tool counts whatever its metadata says", () => {
    expect(followedBy("jira", JSON.stringify({ priority: "P5" }))).toEqual([]);
    expect(followedBy("jira", JSON.stringify({ severity: "warning", muted: "yes" }))).toEqual([]);
    expect(followedBy("sentry", null)).toEqual([]);
  });

  test("a monitoring alert whose metadata cannot be read counts: nothing is called clean by mistake", () => {
    expect(followedBy("prometheus", null)).toEqual([]);
    expect(followedBy("prometheus", "{not json")).toEqual([]);
  });

  test("a deployment whose only outgoing edge is a different relation type is still returned", () => {
    const db = makeDb();
    seedDeploymentWithUnrelatedEdge(db, "d4");
    expect(runIds(db, buildNoDownstreamIncidentSql())).toEqual(["d4"]);
    db.close();
  });
});

// The Task 2 -> Task 3 ruling this pins: the predicate's INNER JOIN to `graph_entity` silently
// drops a deployment with no graph entity of the required type, rather than returning or counting
// it. That is fail-closed and stays, but it must not stay UNCOUNTED — this is the count that makes
// the drop visible.
describe("countNoDownstreamIncidentExclusions", () => {
  test("a deployment with no graph entity at all is absent from results and appears in the count", () => {
    const db = makeDb();
    seedDeploymentWithoutIncident(db, "d5"); // HAS a deployment-typed graph entity, no edge.
    seedDeploymentNoGraphEntity(db, "d6"); // no graph_entity row at all.
    expect(runIds(db, buildNoDownstreamIncidentSql())).toEqual(["d5"]);
    expect(countNoDownstreamIncidentExclusions(db)).toEqual({ excludedNoGraphEntity: 1 });
    db.close();
  });

  test("zero on an empty item table", () => {
    const db = makeDb();
    expect(countNoDownstreamIncidentExclusions(db)).toEqual({ excludedNoGraphEntity: 0 });
    db.close();
  });
});

// Important 4 from the Task 3 review: the gap counts must be SCOPED to the same services/types a
// query used, not global — an unscoped count printed beside a scoped result set reads as
// belonging to it, and a github-scoped query reporting an uncovered gitlab PR's exclusion is
// exactly that misattribution.
describe("countNotTouchingExclusions scope", () => {
  const insertUncoveredPrForService = (db: Database, id: string, service: string): void => {
    db.query(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
       VALUES (?1, ?2, 'pr', ?1, ?1, 0, 0)`,
    ).run(id, service);
  };

  test("a github-scoped count excludes an uncovered gitlab PR", () => {
    const db = makeDb();
    insertUncoveredPrForService(db, "gh-1", "github");
    insertUncoveredPrForService(db, "gl-1", "gitlab");
    expect(countNotTouchingExclusions(db, { services: ["github"] })).toEqual({
      excludedNoCoverage: 1,
      excludedTruncated: 0,
    });
    db.close();
  });

  test("no scope (undefined) matches the previous global behavior", () => {
    const db = makeDb();
    insertUncoveredPrForService(db, "gh-1", "github");
    insertUncoveredPrForService(db, "gl-1", "gitlab");
    expect(countNotTouchingExclusions(db)).toEqual({ excludedNoCoverage: 2, excludedTruncated: 0 });
    db.close();
  });
});

describe("countNoDownstreamIncidentExclusions scope", () => {
  const insertDeploymentNoGraphEntityForService = (
    db: Database,
    id: string,
    service: string,
  ): void => {
    db.query(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
       VALUES (?1, ?2, 'deployment', ?1, ?1, 0, 0)`,
    ).run(id, service);
  };

  test("a github-scoped count excludes an ungraphed gitlab deployment", () => {
    const db = makeDb();
    insertDeploymentNoGraphEntityForService(db, "gh-d1", "github");
    insertDeploymentNoGraphEntityForService(db, "gl-d1", "gitlab");
    expect(countNoDownstreamIncidentExclusions(db, { services: ["github"] })).toEqual({
      excludedNoGraphEntity: 1,
    });
    db.close();
  });
});
