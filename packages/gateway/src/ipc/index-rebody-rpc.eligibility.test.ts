import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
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
  computePendingMetaByService,
  IndexRebodyRpcError,
  parseRebodyParams,
  REBODY_IMPROVABLE_SERVICES,
  REBODY_META_TARGETS,
  resolveTargetServices,
} from "./index-rebody-rpc.ts";
import { seedComplete, seedIncomplete } from "./testing/index-rebody-rpc.test-helpers.ts";

describe("REBODY_IMPROVABLE_SERVICES", () => {
  test("membership verified against every item-writing code path for each service (see file-header comment)", () => {
    // Every item-writing call site for each of these passes body: (the declared-full variant):
    //   bitbucket-sync.ts:137, confluence-sync.ts:150, discord-sync.ts:203,
    //   github-sync.ts:207+247 (pr AND issue), _lib/gmail/api.ts:168, jira-sync.ts:268,
    //   linear-sync.ts:175, notion-sync.ts:245, obsidian-sync.ts:78, outlook-sync.ts:74,
    //   slack-sync.ts:282, snyk-issue-mapping.ts:117, _lib/teams/api.ts:88, monday-sync/item-row.ts.
    for (const service of [
      "bitbucket",
      "confluence",
      "discord",
      "github",
      "gmail",
      "jira",
      "linear",
      "monday",
      "notion",
      "obsidian",
      "outlook",
      "slack",
      "snyk",
      "teams",
    ]) {
      expect(REBODY_IMPROVABLE_SERVICES.has(service)).toBe(true);
    }
  });

  test("notion and confluence can now be improved by rebody", () => {
    expect(REBODY_IMPROVABLE_SERVICES.has("notion")).toBe(true);
    expect(REBODY_IMPROVABLE_SERVICES.has("confluence")).toBe(true);
    expect(cannotImproveAmong({ notion: 3, confluence: 2, zoom: 1 })).toEqual(["zoom"]);
  });

  test("gmail and outlook can now be improved by rebody", () => {
    expect(REBODY_IMPROVABLE_SERVICES.has("gmail")).toBe(true);
    expect(REBODY_IMPROVABLE_SERVICES.has("outlook")).toBe(true);
    expect(cannotImproveAmong({ gmail: 2, outlook: 1, zoom: 1 })).toEqual(["zoom"]);
  });

  test("zoom and nimbus are mixed (some item types migrated, some not) and are deliberately excluded", () => {
    // zoom:transcript passes body: but zoom:meeting passes bodyPreview: — mixed at the service
    // granularity rebody operates at, so zoom is excluded (the safe direction).
    expect(REBODY_IMPROVABLE_SERVICES.has("zoom")).toBe(false);
    // service:"nimbus" web_clip/research_brief pass body: but glossary_term passes bodyPreview: —
    // same mixed-service reasoning.
    expect(REBODY_IMPROVABLE_SERVICES.has("nimbus")).toBe(false);
  });

  test("an unknown/never-seen service defaults to cannot-improve — the point of inverting the list", () => {
    expect(REBODY_IMPROVABLE_SERVICES.has("some-brand-new-connector-nobody-has-heard-of")).toBe(
      false,
    );
  });
});

describe("cannotImproveAmong", () => {
  test("empty pending map yields empty list", () => {
    expect(cannotImproveAmong({})).toEqual([]);
  });

  test("filters to cannot-improve services only, sorted", () => {
    expect(cannotImproveAmong({ slack: 2, figma: 5, jira: 1, zoom: 3 })).toEqual(["figma", "zoom"]);
  });

  test("a pending map with no cannot-improve services yields empty list", () => {
    expect(cannotImproveAmong({ slack: 2, jira: 1 })).toEqual([]);
  });

  test("a service absent from REBODY_IMPROVABLE_SERVICES is reported as cannot-improve by default", () => {
    // This is the behavior the inversion buys: an unrecognized service (never explicitly
    // hardcoded as an exception) is still flagged, because it is simply absent from the
    // inclusion list — no maintenance action was needed to catch it.
    expect(cannotImproveAmong({ "totally-unknown-service": 4 })).toEqual([
      "totally-unknown-service",
    ]);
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
      meta_v: 1,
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
    // `jqlFloorFromMs` would emit a negative year and Jira would answer with an
    // opaque 400; reject it here instead.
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
