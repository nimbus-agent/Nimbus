import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import {
  DEFAULT_DEPLOY_ENVIRONMENTS,
  DEFAULT_EXCLUDE_PR_LABELS,
  DEFAULT_INCIDENT_WINDOW_MINUTES,
  NO_INCIDENT_BINDINGS,
  type ServiceConfig,
} from "../metrics/dora-config.ts";
import { projectDeclaredServices } from "../servicecatalog/declared-projection.ts";
import { readRepoFiles } from "../servicecatalog/repo-file-store.ts";
import {
  buildRepoFileSyncCapabilities,
  refusingRepoFileSyncCapabilities,
} from "./repo-file-capabilities.ts";

const HOUR = 3_600_000;
let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
});
afterEach(() => db.close());

function svc(serviceId: string, repos: ServiceConfig["repos"]): ServiceConfig {
  return {
    serviceId,
    repos,
    pagerdutyServices: [],
    deployWorkflowPattern: /^[Dd]eploy/,
    incidentWindowMinutes: DEFAULT_INCIDENT_WINDOW_MINUTES,
    excludePrLabels: DEFAULT_EXCLUDE_PR_LABELS,
    deployEnvironments: DEFAULT_DEPLOY_ENVIRONMENTS,
    severityP1Aliases: [],
    ...NO_INCIDENT_BINDINGS,
  };
}

const MISSING = {
  path: "CODEOWNERS",
  status: "missing" as const,
  content: null,
  sizeBytes: null,
  detail: null,
};

describe("repo-file sync capabilities", () => {
  test("due lists the provider's bound repos, never fetched first, then oldest, skipping fresh ones", () => {
    projectDeclaredServices(
      db,
      [
        svc("pay", [
          { provider: "github", providerId: "acme/pay" },
          { provider: "gitlab", providerId: "g/pay" },
        ]),
        svc("web", [
          { provider: "github", providerId: "acme/web" },
          { provider: "github", providerId: "acme/old" },
        ]),
      ],
      1,
    );
    const gh = buildRepoFileSyncCapabilities(db, "github");
    const now = 100 * HOUR;
    gh.recordOwnRepoFiles("github:acme/old", [{ ...MISSING, fetchedAt: now - 7 * HOUR }]);
    gh.recordOwnRepoFiles("github:acme/web", [{ ...MISSING, fetchedAt: now - HOUR }]);
    expect(gh.repoFileDue(now)).toEqual(["acme/pay", "acme/old"]);
    expect(buildRepoFileSyncCapabilities(db, "gitlab").repoFileDue(now)).toEqual(["g/pay"]);
  });

  test("a service records only its own provider's repos", () => {
    const gh = buildRepoFileSyncCapabilities(db, "github");
    expect(() => gh.recordOwnRepoFiles("gitlab:g/p", [{ ...MISSING, fetchedAt: 1 }])).toThrow();
  });

  test("other services cannot use the capabilities", () => {
    const slack = buildRepoFileSyncCapabilities(db, "slack");
    expect(() => slack.repoFileDue(1)).toThrow();
  });

  test("prune drops rows of repos no declared service binds any more", () => {
    projectDeclaredServices(db, [svc("pay", [{ provider: "github", providerId: "acme/pay" }])], 1);
    const gh = buildRepoFileSyncCapabilities(db, "github");
    gh.recordOwnRepoFiles("github:acme/pay", [{ ...MISSING, fetchedAt: 1 }]);
    gh.recordOwnRepoFiles("github:acme/gone", [{ ...MISSING, fetchedAt: 1 }]);
    expect(gh.pruneUnboundRepoFiles()).toBe(1);
    expect(readRepoFiles(db, "github:acme/gone")).toEqual([]);
    expect(readRepoFiles(db, "github:acme/pay")).toHaveLength(1);
  });

  test("an unreadable or odd service row binds nothing, and the rest still count", () => {
    projectDeclaredServices(db, [svc("pay", [{ provider: "github", providerId: "acme/pay" }])], 1);
    const insert = db.query(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, metadata) VALUES (?, 'nimbus', 'service', ?, ?, 1, 1, ?)",
    );
    insert.run("odd-null", "odd-null", "odd", null);
    insert.run("odd-json", "odd-json", "odd", "{not json");
    insert.run("odd-shape", "odd-shape", "odd", JSON.stringify({ repos: "github:acme/x" }));
    insert.run("odd-entry", "odd-entry", "odd", JSON.stringify({ repos: [7, "github:acme/z"] }));
    expect(buildRepoFileSyncCapabilities(db, "github").repoFileDue(1)).toEqual([
      "acme/pay",
      "acme/z",
    ]);
  });

  test("repos never fetched are ordered by id", () => {
    projectDeclaredServices(
      db,
      [
        svc("b", [{ provider: "github", providerId: "acme/b" }]),
        svc("a", [{ provider: "github", providerId: "acme/a" }]),
      ],
      1,
    );
    expect(buildRepoFileSyncCapabilities(db, "github").repoFileDue(1)).toEqual([
      "acme/a",
      "acme/b",
    ]);
  });

  test("the refusing variant refuses every capability", () => {
    const refuse = (what: string): never => {
      throw new Error(`refused ${what}`);
    };
    const r = refusingRepoFileSyncCapabilities(refuse);
    expect(() => r.repoFileDue(1)).toThrow("refused repoFileDue");
    expect(() => r.recordOwnRepoFiles("github:a/b", [])).toThrow("refused recordOwnRepoFiles");
    expect(() => r.pruneUnboundRepoFiles()).toThrow("refused pruneUnboundRepoFiles");
  });

  test("other services can neither record nor prune", () => {
    const slack = buildRepoFileSyncCapabilities(db, "slack");
    expect(() => slack.recordOwnRepoFiles("slack:x", [])).toThrow();
    expect(() => slack.pruneUnboundRepoFiles()).toThrow();
  });
});
