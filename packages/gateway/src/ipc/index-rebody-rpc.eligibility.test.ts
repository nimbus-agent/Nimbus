import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gitlabMrMetadata } from "../connectors/_lib/gitlab/events.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "../connectors/connector-sync-test-helpers.ts";
import { GIT_COMMIT_META_VERSION } from "../connectors/git-commit-meta.ts";
import { upsertLinearProject } from "../connectors/linear-projects.ts";
import { OUTLOOK_MAIL_META_VERSION } from "../connectors/outlook-mail-meta.ts";
import { PAGERDUTY_INCIDENT_META_VERSION } from "../connectors/pagerduty-attribution.ts";
import { PR_META_VERSION } from "../connectors/pr-meta.ts";
import { TICKET_META_VERSION } from "../connectors/ticket-depth.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import {
  buildTargetServicesSql,
  cannotImproveAmong,
  computePendingByService,
  computePendingByType,
  computePendingMetaByService,
  IndexRebodyRpcError,
  parseRebodyParams,
  REBODY_IMPROVABLE_TYPES,
  REBODY_META_TARGETS,
  resolveTargetServices,
} from "./index-rebody-rpc.ts";
import { seedComplete, seedIncomplete } from "./testing/index-rebody-rpc.test-helpers.ts";
import {
  GATEWAY_SRC_ROOT,
  scanItemBodyWriters,
} from "./testing/rebody-item-writers.test-helpers.ts";

describe("REBODY_IMPROVABLE_TYPES", () => {
  test("matches every declared-full body writer in packages/gateway/src (AST drift guard)", () => {
    const { fullBodyTypes, previewOnlyTypes } = scanItemBodyWriters();
    // `nimbus` rows are made on this computer: no connector can fetch them again.
    const missingFromList = [...fullBodyTypes]
      .filter((t) => !t.startsWith("nimbus:") && !REBODY_IMPROVABLE_TYPES.has(t))
      .sort((a, b) => a.localeCompare(b));
    const listedButNotFull = [...REBODY_IMPROVABLE_TYPES]
      .filter((t) => !fullBodyTypes.has(t))
      .sort((a, b) => a.localeCompare(b));
    const listedAsPreviewOnly = [...REBODY_IMPROVABLE_TYPES]
      .filter((t) => previewOnlyTypes.has(t))
      .sort((a, b) => a.localeCompare(b));
    expect(missingFromList).toEqual([]);
    expect(listedButNotFull).toEqual([]);
    expect(listedAsPreviewOnly).toEqual([]);
  });

  test("AST drift guard catches a connector changed from body to bodyPreview without updating the list", () => {
    const rel = "connectors/firehydrant-incident-mapping.ts";
    const original = readFileSync(join(GATEWAY_SRC_ROOT, rel), "utf8");
    const mutated = original.replace("body: bodyOf(incident),", "bodyPreview: bodyOf(incident),");
    expect(mutated).not.toBe(original);
    const { fullBodyTypes, previewOnlyTypes } = scanItemBodyWriters(GATEWAY_SRC_ROOT, {
      [rel]: mutated,
    });
    expect(fullBodyTypes.has("firehydrant:response_incident")).toBe(false);
    expect(previewOnlyTypes.has("firehydrant:response_incident")).toBe(true);
    expect([...REBODY_IMPROVABLE_TYPES].filter((t) => !fullBodyTypes.has(t))).toContain(
      "firehydrant:response_incident",
    );
  });

  test("AST drift guard treats `body: undefined` as a preview, like the item store", () => {
    const rel = "connectors/firehydrant-incident-mapping.ts";
    const original = readFileSync(join(GATEWAY_SRC_ROOT, rel), "utf8");
    const mutated = original.replace("body: bodyOf(incident),", "body: undefined,");
    expect(mutated).not.toBe(original);
    const { fullBodyTypes } = scanItemBodyWriters(GATEWAY_SRC_ROOT, { [rel]: mutated });
    expect(fullBodyTypes.has("firehydrant:response_incident")).toBe(false);
    expect([...REBODY_IMPROVABLE_TYPES].filter((t) => !fullBodyTypes.has(t))).toContain(
      "firehydrant:response_incident",
    );
  });

  test("files with rows whose service or type the scanner cannot resolve are the known ones", () => {
    // A new file here means a writer the drift guard does not check: make its `service` and `type`
    // resolvable, or add it to this list.
    expect([...scanItemBodyWriters().unresolvedFiles].sort((a, b) => a.localeCompare(b))).toEqual([
      "connectors/_lib/gitlab/events.ts",
      "connectors/_lib/item-builder.ts",
      "connectors/extension-sync/sync-response.ts",
      "connectors/flagsmith-catalog.ts",
      "connectors/github-security/alert-mapping.ts",
      "connectors/github-sync/row-patch.ts",
      "connectors/imap-email-mapping.ts",
      "connectors/launchdarkly-segments.ts",
      "connectors/monitoring/alert-item.ts",
      "connectors/oncall-shift-items.ts",
      "connectors/statsig-sync.ts",
      "glossary/glossary-project.ts",
      "index/item-store.ts",
      "multimodal/understanding-item.ts",
    ]);
  });

  test("AST drift guard reports a row whose type it cannot resolve", () => {
    const rel = "connectors/firehydrant-incident-mapping.ts";
    const original = readFileSync(join(GATEWAY_SRC_ROOT, rel), "utf8");
    const mutated = original.replace("type: FIREHYDRANT_ITEM_TYPE,", "type: incidentType(),");
    expect(mutated).not.toBe(original);
    const { unresolvedFiles } = scanItemBodyWriters(GATEWAY_SRC_ROOT, { [rel]: mutated });
    expect(unresolvedFiles.has(rel)).toBe(true);
  });

  test("outlook, jira, firehydrant, google_drive, zoom, and nimbus are classified per item type", () => {
    expect(REBODY_IMPROVABLE_TYPES.has("outlook:email")).toBe(true);
    expect(REBODY_IMPROVABLE_TYPES.has("outlook:event")).toBe(false);
    expect(REBODY_IMPROVABLE_TYPES.has("jira:issue")).toBe(true);
    expect(REBODY_IMPROVABLE_TYPES.has("jira:alert")).toBe(false);
    expect(REBODY_IMPROVABLE_TYPES.has("firehydrant:response_incident")).toBe(true);
    expect(REBODY_IMPROVABLE_TYPES.has("google_drive:doc")).toBe(true);
    expect(REBODY_IMPROVABLE_TYPES.has("google_drive:file")).toBe(false);
    expect(REBODY_IMPROVABLE_TYPES.has("zoom:transcript")).toBe(true);
    expect(REBODY_IMPROVABLE_TYPES.has("zoom:meeting")).toBe(false);
    expect(REBODY_IMPROVABLE_TYPES.has("nimbus:web_clip")).toBe(false);
    expect(REBODY_IMPROVABLE_TYPES.has("nimbus:glossary_term")).toBe(false);
    expect(REBODY_IMPROVABLE_TYPES.has("some-brand-new-connector:item")).toBe(false);
  });
});

describe("cannotImproveAmong", () => {
  test("empty pending map yields empty list", () => {
    expect(cannotImproveAmong({})).toEqual([]);
  });

  test("names whole services when no type is improvable, and service:type when only some are", () => {
    expect(
      cannotImproveAmong({
        "slack:message": 2,
        "figma:file": 3,
        "figma:comment": 2,
        "jira:issue": 1,
        "jira:alert": 4,
        "outlook:email": 1,
        "outlook:event": 2,
        "firehydrant:response_incident": 1,
        "zoom:meeting": 3,
      }),
    ).toEqual(["figma", "jira:alert", "outlook:event", "zoom:meeting"]);
  });

  test("a pending map with only improvable types yields empty list", () => {
    expect(
      cannotImproveAmong({
        "slack:message": 2,
        "jira:issue": 1,
        "firehydrant:response_incident": 1,
      }),
    ).toEqual([]);
  });

  test("a service absent from REBODY_IMPROVABLE_TYPES is reported by service name by default", () => {
    expect(cannotImproveAmong({ "totally-unknown-service:item": 4 })).toEqual([
      "totally-unknown-service",
    ]);
  });
});

describe("computePendingByType", () => {
  test("groups incomplete rows by service:type, excluding complete rows", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    seedIncomplete(db, "outlook", "1", "email");
    seedIncomplete(db, "outlook", "2", "event");
    seedComplete(db, "outlook", "3", "email");
    expect(computePendingByType(db)).toEqual({ "outlook:email": 1, "outlook:event": 1 });
  });
});

describe("computePendingByService", () => {
  test("empty index returns empty object", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    expect(computePendingByService(db)).toEqual({});
  });

  test("groups pending counts per service, excluding complete rows", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    seedIncomplete(db, "gmail", "1");
    seedIncomplete(db, "gmail", "2");
    seedComplete(db, "gmail", "3");
    seedIncomplete(db, "github", "1");
    expect(computePendingByService(db)).toEqual({ gmail: 2, github: 1 });
  });
});

describe("buildTargetServicesSql", () => {
  test("no type filter", () => {
    const { sql, params } = buildTargetServicesSql({});
    expect(sql).not.toContain(") AND type = ? ORDER BY");
    // One (service, version) pair per registered service, and nothing else.
    expect(params).toEqual(
      REBODY_META_TARGETS.flatMap((t) =>
        t.type === undefined
          ? [t.service, t.requiredMetaVersion]
          : [t.service, t.type, t.requiredMetaVersion],
      ),
    );
  });

  test("with type filter", () => {
    const { sql, params } = buildTargetServicesSql({ type: "issue" });
    expect(sql).toContain("AND type = ?");
    // The type filter is appended AFTER the metadata pairs — order is load-bearing,
    // since these are positional `?` bindings.
    expect(params.at(-1)).toBe("issue");
    expect(params).toHaveLength(
      REBODY_META_TARGETS.flatMap((t) =>
        t.type === undefined
          ? [t.service, t.requiredMetaVersion]
          : [t.service, t.type, t.requiredMetaVersion],
      ).length + 1,
    );
  });
});

describe("rebody eligibility by metadata version", () => {
  function freshDb(): Database {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    return db;
  }

  /** A row with a genuinely complete body, plus whatever metadata is passed. */
  function seedCompleteWithMeta(
    db: Database,
    service: string,
    externalId: string,
    type: string,
    metadata: Record<string, unknown>,
  ) {
    upsertIndexedItem(db, {
      service,
      type,
      externalId,
      title: "T",
      body: "short full body",
      modifiedAt: 1,
      syncedAt: 1,
      metadata,
    });
  }

  test("a service with complete bodies but stale metadata is eligible", () => {
    const db = freshDb();
    seedCompleteWithMeta(db, "jira", "PROJ-1", "issue", { jiraId: "1", key: "PROJ-1" });
    expect(resolveTargetServices({ service: "jira" }, db)).toEqual(["jira"]);
  });

  test("a service current on both counts is still refused", () => {
    const db = freshDb();
    seedCompleteWithMeta(db, "jira", "PROJ-1", "issue", {
      jiraId: "1",
      key: "PROJ-1",
      meta_v: TICKET_META_VERSION,
    });
    expect(() => resolveTargetServices({ service: "jira" }, db)).toThrow(/nothing to recover/);
  });

  test("a service with no metadata requirement keeps body-only eligibility", () => {
    const db = freshDb();
    seedCompleteWithMeta(db, "slack", "C1", "message", {});
    expect(() => resolveTargetServices({ service: "slack" }, db)).toThrow(/nothing to recover/);
  });

  test("an incomplete body is still eligible regardless of metadata version", () => {
    const db = freshDb();
    seedIncomplete(db, "slack", "C1");
    expect(resolveTargetServices({ service: "slack" }, db)).toEqual(["slack"]);
  });

  test("sinceDays is validated, not silently dropped", () => {
    expect(parseRebodyParams({ sinceDays: 365 }).sinceDays).toBe(365);
    expect(() => parseRebodyParams({ sinceDays: 0 })).toThrow(/positive/);
    expect(() => parseRebodyParams({ sinceDays: -5 })).toThrow(/positive/);
    expect(() => parseRebodyParams({ sinceDays: "365" })).toThrow(/positive/);
  });

  test("a sinceDays window reaching before 1970 is refused with a legible message", () => {
    // Refused here, not by the service with an error of its own.
    expect(() => parseRebodyParams({ sinceDays: 40_000 })).toThrow(/before 1970/);
  });

  test("omitting sinceDays leaves it unset", () => {
    expect(parseRebodyParams({}).sinceDays).toBeUndefined();
  });
});

describe("resolveTargetServices", () => {
  test("explicit service with a matching pending row short-circuits the query", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    seedIncomplete(db, "slack", "1");
    expect(resolveTargetServices({ service: "slack" }, db)).toEqual(["slack"]);
  });

  test("explicit service with NO pending rows throws -32602 (refuses to spend API quota on nothing)", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    expect(() => resolveTargetServices({ service: "totally-unknown" }, db)).toThrow(
      IndexRebodyRpcError,
    );
  });

  test("explicit service that HAS pending rows but none of the requested type throws -32602 (type is honoured, not silently ignored)", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    // jira has a pending "message" row but the caller asks for type "issue" — must not silently
    // fall back to re-walking all of jira ignoring the type filter.
    seedIncomplete(db, "jira", "1", "message");
    let thrown: IndexRebodyRpcError | undefined;
    try {
      resolveTargetServices({ service: "jira", type: "issue" }, db);
    } catch (e) {
      thrown = e as IndexRebodyRpcError;
    }
    expect(thrown).toBeInstanceOf(IndexRebodyRpcError);
    expect(thrown?.message).toMatch(/type "issue"/);
  });

  test("explicit service + type that DOES match proceeds normally", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    seedIncomplete(db, "jira", "1", "issue");
    expect(resolveTargetServices({ service: "jira", type: "issue" }, db)).toEqual(["jira"]);
  });

  test("auto-detects distinct services with pending rows", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    seedIncomplete(db, "b", "1");
    seedIncomplete(db, "a", "1");
    seedComplete(db, "c", "1");
    expect(resolveTargetServices({}, db)).toEqual(["a", "b"]);
  });

  test("limit caps the auto-detected list", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    seedIncomplete(db, "b", "1");
    seedIncomplete(db, "a", "1");
    expect(resolveTargetServices({ limit: 1 }, db)).toEqual(["a"]);
  });
});

describe("REBODY_META_TARGETS", () => {
  test("keeps the service-wide ticket and incident targets", () => {
    expect(REBODY_META_TARGETS).toContainEqual({
      service: "pagerduty",
      requiredMetaVersion: PAGERDUTY_INCIDENT_META_VERSION,
    });
    expect(REBODY_META_TARGETS).toContainEqual({
      service: "jira",
      requiredMetaVersion: TICKET_META_VERSION,
    });
  });

  test("registers the contract targets type-scoped", () => {
    expect(REBODY_META_TARGETS).toContainEqual({
      service: "github",
      type: "pr",
      requiredMetaVersion: PR_META_VERSION,
    });
    expect(REBODY_META_TARGETS).toContainEqual({
      service: "filesystem",
      type: "git_commit",
      requiredMetaVersion: GIT_COMMIT_META_VERSION,
    });
    // ci_run is never a target: the CI syncs fetch only recent runs, so older rows could never
    // reach the current meta_v and would keep pendingMeta non-zero forever (ruling R10).
    expect(REBODY_META_TARGETS.filter((t) => t.type === "ci_run")).toEqual([]);
  });

  test("outlook mail is a target; github issue and apple event are deliberately NOT (Phase 10 MB1)", () => {
    expect(REBODY_META_TARGETS).toContainEqual({
      service: "outlook",
      type: "email",
      requiredMetaVersion: OUTLOOK_MAIL_META_VERSION,
    });
    // The only writers of a github issue row are the events feed (no issue list: an old row can
    // never be re-walked) and the open-work snapshot (which refreshes its own members): a target
    // would stay pending forever.
    expect(REBODY_META_TARGETS.filter((t) => t.service === "github" && t.type === "issue")).toEqual(
      [],
    );
    // apple re-fetches the whole CalDAV window on every sync, so its events reach the new meta_v
    // without rebody, and an event older than the window could never be re-walked.
    expect(REBODY_META_TARGETS.filter((t) => t.service === "apple")).toEqual([]);
  });

  test("an outlook email without meta_v is pending; one with it is not; an event is never counted", () => {
    const db = createMemoryIndexDb();
    const ins = (id: string, type: string, meta: unknown): void => {
      db.run(
        `INSERT INTO item (id, service, type, external_id, title, url, modified_at, metadata, synced_at, body_complete)
         VALUES (?, 'outlook', ?, ?, ?, NULL, 1, ?, 1, 1)`,
        [id, type, id, id, JSON.stringify(meta)],
      );
    };
    ins("outlook:m1", "email", { receivedDateTime: "2026-11-01T00:00:00Z" });
    ins("outlook:m2", "email", { is_read: true, meta_v: OUTLOOK_MAIL_META_VERSION });
    ins("outlook:e1", "event", {});
    expect(computePendingMetaByService(db)).toEqual({ outlook: 1 });
    db.close();
  });

  test("a github issue below version is NOT pending; a github pr below version is", () => {
    const db = createMemoryIndexDb();
    const ins = (id: string, type: string, meta: unknown): void => {
      db.run(
        `INSERT INTO item (id, service, type, external_id, title, url, modified_at, metadata, synced_at, body_complete)
         VALUES (?, 'github', ?, ?, ?, NULL, 1, ?, 1, 1)`,
        [id, type, id, id, JSON.stringify(meta)],
      );
    };
    ins("github:i1", "issue", {});
    ins("github:p1", "pr", {});
    ins("github:p2", "pr", { meta_v: PR_META_VERSION });
    expect(computePendingMetaByService(db)).toEqual({ github: 1 });
    db.close();
  });

  test("a commented-only GitLab MR row written by the real writer is NOT pending", () => {
    const db = createMemoryIndexDb();
    const meta = gitlabMrMetadata(
      {
        pathWithNamespace: "acme/app",
        iid: 9,
        actionName: "commented on",
        eventCreatedAt: "2026-10-03T09:00:00Z",
      },
      null,
    );
    expect("state" in meta).toBe(false);
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, url, modified_at, metadata, synced_at, body_complete)
       VALUES ('gitlab:mr9', 'gitlab', 'pr', 'mr9', 't', NULL, 1, ?, 1, 1)`,
      [JSON.stringify(meta)],
    );
    expect(computePendingMetaByService(db)["gitlab"] ?? 0).toBe(0);
    db.close();
  });

  test("a row matched by two targets of one service counts once", () => {
    const db = createMemoryIndexDb();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, url, modified_at, metadata, synced_at, body_complete)
       VALUES ('jira:1', 'jira', 'issue', 'k1', 't', NULL, 1, '{}', 1, 1)`,
    );
    expect(
      computePendingMetaByService(db, [
        { service: "jira", requiredMetaVersion: 1 },
        { service: "jira", type: "issue", requiredMetaVersion: 1 },
      ]),
    ).toEqual({ jira: 1 });
    db.close();
  });
});

describe("a freshly synced linear:project row", () => {
  test("is not rebody-pending, even with a body over the 512 default cap", () => {
    const db = createMemoryIndexDb();
    const ctx = syncTestContext(db, createStubVault({ "linear.api_key": "k" }), "linear");
    upsertLinearProject(
      ctx,
      {
        id: "proj-1",
        name: "Payments",
        content: "x".repeat(5000),
        status: { type: "started", name: "In Progress" },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-02-01T00:00:00.000Z",
      },
      1,
    );
    const row = db.query("SELECT body_complete AS c FROM item WHERE type = 'project'").get() as {
      c: number;
    };
    expect(row.c).toBe(1);
    expect(computePendingByService(db)).toEqual({});
    expect(computePendingMetaByService(db)).toEqual({});
    db.close();
  });
});
