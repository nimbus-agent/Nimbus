import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { runImpact } from "./impact.ts";
import { freshDb } from "./testing/impact.test-helpers.ts";

describe("runImpact", () => {
  test("subDownstreamCode emits a downstream_repo finding via reverse `depends_on`", async () => {
    const db = freshDb();
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, pinned) VALUES " +
        "('seed', 'github', 'pr', 'acme/x#1', 't', '', 0, 0, 0)",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:symbol:target', 'symbol', 'item:filesystem:src/target.ts', 'src/target.ts', 'filesystem', '{}')",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:symbol:consumer', 'symbol', 'item:filesystem:src/consumer.ts', 'src/consumer.ts', 'filesystem', '{}')",
    );
    db.run(
      "INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES " +
        "('graph:symbol:consumer', 'graph:symbol:target', 'depends_on', 0)",
    );
    const brief = await runImpact(
      { fileOrPrUrl: "src/target.ts" },
      { db, sessionId: "t-dc", notify: () => {} },
    );
    const downstreamCode = brief.affected.filter((f) => f.category === "downstream_repo");
    expect(downstreamCode).toHaveLength(1);
    expect(downstreamCode[0]?.affectedItemId).toBe("graph:symbol:consumer");
    expect(downstreamCode[0]?.pathSummary).toContain("depends_on");
  });

  test("subOncall surfaces a missing_connector gap when PagerDuty is not configured", async () => {
    const db = freshDb();
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, pinned) VALUES " +
        "('seed', 'github', 'pr', 'acme/x#1', 't', '', 0, 0, 0)",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:symbol:s', 'symbol', 'item:filesystem:src/s.ts', 'src/s.ts', 'filesystem', '{}')",
    );
    const brief = await runImpact(
      { fileOrPrUrl: "src/s.ts" },
      { db, sessionId: "t-oc-miss", notify: () => {} },
    );
    const missingConnectorGaps = brief.gaps.filter(
      (g) => g.category === "missing_connector" && g.detail.includes("pagerduty"),
    );
    expect(missingConnectorGaps.length).toBeGreaterThanOrEqual(1);
  });

  test("subOncall emits an oncall_rotation finding via `belongs_to` when PagerDuty is configured", async () => {
    const db = freshDb();
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, pinned) VALUES " +
        "('seed', 'github', 'pr', 'acme/x#1', 't', '', 0, 0, 0)",
    );
    db.run(
      "INSERT INTO sync_state (connector_id, last_sync_at, next_sync_token) VALUES " +
        "('pagerduty', 0, '')",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:symbol:s', 'symbol', 'item:filesystem:src/s.ts', 'src/s.ts', 'filesystem', '{}')",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:oncall:r1', 'oncall_rotation', 'pagerduty:rot-1', 'Primary On-Call', 'pagerduty', '{}')",
    );
    db.run(
      "INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES " +
        "('graph:symbol:s', 'graph:oncall:r1', 'belongs_to', 0)",
    );
    const brief = await runImpact(
      { fileOrPrUrl: "src/s.ts" },
      { db, sessionId: "t-oc-hit", notify: () => {} },
    );
    const oncallFindings = brief.affected.filter((f) => f.category === "oncall_rotation");
    expect(oncallFindings).toHaveLength(1);
    expect(oncallFindings[0]?.affectedItemId).toBe("graph:oncall:r1");
    expect(oncallFindings[0]?.serviceId).toBe("pagerduty");
  });

  test("subDashboards emits a dashboard finding via `upstream_refs` when dashboard entities exist", async () => {
    const db = freshDb();
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, pinned) VALUES " +
        "('seed', 'github', 'pr', 'acme/x#1', 't', '', 0, 0, 0)",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:symbol:s', 'symbol', 'item:filesystem:src/s.ts', 'src/s.ts', 'filesystem', '{}')",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:dash:1', 'dashboard', 'metabase:42', 'Revenue Dashboard', 'metabase', '{}')",
    );
    db.run(
      "INSERT OR IGNORE INTO graph_relation_type (name, directed) VALUES ('upstream_refs', 1)",
    );
    db.run(
      "INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES " +
        "('graph:symbol:s', 'graph:dash:1', 'upstream_refs', 0)",
    );
    const brief = await runImpact(
      { fileOrPrUrl: "src/s.ts" },
      { db, sessionId: "t-dash", notify: () => {} },
    );
    const dashFindings = brief.affected.filter((f) => f.category === "dashboard");
    expect(dashFindings).toHaveLength(1);
    expect(dashFindings[0]?.affectedItemId).toBe("graph:dash:1");
    expect(dashFindings[0]?.pathSummary).toContain("upstream_refs");
  });

  test("sub-agent error path: failed sub-agents surface missing_connector gaps (with errorText)", async () => {
    // Build a real DB so resolveStartEntity + detectEmptyIndex work fine.
    // We need resolved != null so sub-agents reach their .all() calls.
    // Then wrap .all() to throw so the coordinator catches it → status:"error" → gap.
    const realDb = freshDb();
    // Insert one item so empty_index gap is suppressed.
    realDb.run(
      "INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, pinned) VALUES " +
        "('seed-err', 'github', 'pr', 'acme/z#1', 't', '', " +
        String(Date.now()) +
        ", 0, 0)",
    );
    // Insert a symbol so resolveStartEntity returns non-null (resolved is not null).
    realDb.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:symbol:err-target', 'symbol', 'item:filesystem:src/err.ts', 'src/err.ts', 'filesystem', '{}')",
    );
    // Insert pagerduty sync_state so subOncall passes the connector check.
    realDb.run(
      "INSERT INTO sync_state (connector_id, last_sync_at, next_sync_token) VALUES " +
        "('pagerduty', 0, '')",
    );
    // Insert a dashboard entity so subDashboards passes the entity-type check.
    realDb.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:dash:err1', 'dashboard', 'metabase:err-1', 'Err Dashboard', 'metabase', '{}')",
    );
    // Insert a pipeline_run entity so subPipelines passes the entity-type check.
    realDb.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:pipeline:err1', 'pipeline_run', 'github:err-run', 'Err Run', 'github', '{}')",
    );

    // Wrap .all() to throw for the edges, which only the sub-agent tasks read, inside coordinator.run.
    const fakeDb = new Proxy(realDb, {
      get(target: Database, prop: string | symbol) {
        if (prop === "query") {
          return (sql: string) => {
            const stmt = target.query(sql);
            return new Proxy(stmt, {
              get(stmtTarget, stmtProp: string | symbol) {
                if (stmtProp === "all" && sql.includes("graph_relation")) {
                  return (..._args: unknown[]) => {
                    throw new Error("simulated sub-agent DB failure");
                  };
                }
                const val = Reflect.get(stmtTarget, stmtProp);
                return typeof val === "function" ? val.bind(stmtTarget) : val;
              },
            });
          };
        }
        const val = Reflect.get(target, prop);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as unknown as Database;

    const brief = await runImpact(
      { fileOrPrUrl: "src/err.ts" },
      { db: fakeDb, sessionId: "t-sub-err", notify: () => {} },
    );

    // Sub-agents that call .all() should have failed → missing_connector gaps with errorText.
    const failGaps = brief.gaps.filter(
      (g) =>
        g.category === "missing_connector" &&
        g.detail.includes("impact sub-agent") &&
        g.detail.includes("simulated sub-agent DB failure"),
    );
    expect(failGaps.length).toBeGreaterThanOrEqual(1);
  });

  test("subPipelines — finds pipeline via repoIds (hops=2, via-repo pathSummary)", async () => {
    // Set up a PR whose repo has a triggers->ci_run edge. Since start.repoIds.length > 0,
    // subPipelines uses hops=2 and the via-repo pathSummary.
    const db = freshDb();
    // The item's primary key IS the `pr` graph_entity's external_id — same invariant as
    // `graph-populator.ts`'s `syncPrGraph`; a mismatched id would never resolve.
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, " +
        "metadata, resolve_key, modified_at, synced_at, pinned) VALUES " +
        "('github:acme/svc#9', 'github', 'pr', 'acme/svc#9', 't', '', " +
        "'https://github.com/acme/svc/pull/9', 'https://github.com/acme/svc/pull/9', " +
        "'{\"repo\":\"acme/svc\"}', 'https://github.com/acme/svc/pull/9', " +
        String(Date.now()) +
        ", 0, 0)",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:pr:pipe1', 'pr', 'github:acme/svc#9', 'acme/svc#9', 'github', '{}')",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:repo:svc', 'repo', 'github:acme/svc', 'acme/svc', 'github', '{}')",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:ci:run1', 'ci_run', 'github:ci-run-1', 'CI Run #1', 'github', '{}')",
    );
    db.run("INSERT OR IGNORE INTO graph_relation_type (name, directed) VALUES ('triggers', 1)");
    db.run(
      "INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES " +
        "('graph:repo:svc', 'graph:ci:run1', 'triggers', 0)",
    );

    const brief = await runImpact(
      { fileOrPrUrl: "https://github.com/acme/svc/pull/9" },
      { db, sessionId: "t-pipe-repo", notify: () => {} },
    );

    const pipeFindings = brief.affected.filter((f) => f.category === "pipeline");
    expect(pipeFindings).toHaveLength(1);
    expect(pipeFindings[0]?.hops).toBe(2);
    expect(pipeFindings[0]?.pathSummary).toContain("in_repo");
    expect(pipeFindings[0]?.affectedItemId).toBe("graph:ci:run1");
  });

  test("subPipelines — returns empty when pipeline_run entities exist but no triggers edges match", async () => {
    // Insert a pipeline_run entity so detectMissingEntityType('pipeline_run') returns null,
    // but no triggers relation so the query returns 0 rows → subPipelines returns {}.
    const db = freshDb();
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, pinned) VALUES " +
        "('seed-nopipe', 'github', 'pr', 'acme/q#2', 't', '', " +
        String(Date.now()) +
        ", 0, 0)",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:symbol:q', 'symbol', 'item:filesystem:src/q.ts', 'src/q.ts', 'filesystem', '{}')",
    );
    // pipeline_run entity exists (satisfies detectMissingEntityType check) but is unrelated.
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:pipeline:p1', 'pipeline_run', 'github:run-999', 'Unrelated Run', 'github', '{}')",
    );
    // No triggers edge for the symbol entity.

    const brief = await runImpact(
      { fileOrPrUrl: "src/q.ts" },
      { db, sessionId: "t-nopipe", notify: () => {} },
    );

    // pipeline category should not appear in affected (empty {} from subPipelines).
    const pipeFindings = brief.affected.filter((f) => f.category === "pipeline");
    expect(pipeFindings).toHaveLength(0);
    // And no pipeline_run missing_entity_type gap either.
    const pipeGap = brief.gaps.filter(
      (g) => g.category === "missing_entity_type" && g.detail.includes("pipeline_run"),
    );
    expect(pipeGap).toHaveLength(0);
  });

  test("subOncall — null start with pagerduty configured produces missing_relation_emit gap", async () => {
    // pagerduty is configured (sync_state row) so detectMissingConnector returns null.
    // start is null because the search string matches nothing.
    const db = freshDb();
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, pinned) VALUES " +
        "('seed-oc-null', 'github', 'pr', 'acme/y#3', 't', '', " +
        String(Date.now()) +
        ", 0, 0)",
    );
    db.run(
      "INSERT INTO sync_state (connector_id, last_sync_at, next_sync_token) VALUES " +
        "('pagerduty', 0, '')",
    );
    // The search string matches no entity or item.
    const brief = await runImpact(
      { fileOrPrUrl: "xyzzy-no-match-at-all-12345" },
      { db, sessionId: "t-oc-null-start", notify: () => {} },
    );

    const oncallNullGap = brief.gaps.filter(
      (g) =>
        g.category === "missing_relation_emit" &&
        g.detail.includes("belongs_to") &&
        g.detail.includes("start entity"),
    );
    expect(oncallNullGap.length).toBeGreaterThanOrEqual(1);
  });

  test("subDownstreamRepos — emits a service finding when repo entity is found via repoIds", async () => {
    // Exercises the rows.length > 0 path in subDownstreamRepos: a PR whose matching repo
    // is in the DB produces a 'service' finding.
    const db = freshDb();
    // The item's primary key IS the `pr` graph_entity's external_id — same invariant as
    // `graph-populator.ts`'s `syncPrGraph`; a mismatched id would never resolve.
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, " +
        "metadata, resolve_key, modified_at, synced_at, pinned) VALUES " +
        "('github:acme/mrepo#1', 'github', 'pr', 'acme/mrepo#1', 't', '', " +
        "'https://github.com/acme/mrepo/pull/1', 'https://github.com/acme/mrepo/pull/1', " +
        "'{\"repo\":\"acme/mrepo\"}', 'https://github.com/acme/mrepo/pull/1', " +
        String(Date.now()) +
        ", 0, 0)",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:pr:dr1', 'pr', 'github:acme/mrepo#1', 'acme/mrepo#1', 'github', '{}')",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:repo:mrepo', 'repo', 'github:acme/mrepo', 'acme/mrepo', 'github', '{}')",
    );
    const brief = await runImpact(
      { fileOrPrUrl: "https://github.com/acme/mrepo/pull/1" },
      { db, sessionId: "t-dr-found", notify: () => {} },
    );
    const serviceFindings = brief.affected.filter((f) => f.category === "service");
    expect(serviceFindings).toHaveLength(1);
    expect(serviceFindings[0]?.affectedItemId).toBe("graph:repo:mrepo");
    expect(serviceFindings[0]?.pathSummary).toContain("in_repo");
  });
});
