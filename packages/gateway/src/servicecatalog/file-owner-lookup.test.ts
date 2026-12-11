import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { upsertGraphEntityNamespaced, upsertGraphRelation } from "../graph/relationship-graph.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import {
  DEFAULT_DEPLOY_ENVIRONMENTS,
  DEFAULT_EXCLUDE_PR_LABELS,
  DEFAULT_INCIDENT_WINDOW_MINUTES,
  NO_INCIDENT_BINDINGS,
} from "../metrics/dora-config.ts";
import { repoUrnForRoot } from "../ownership/ownership-store.ts";
import { ownersForPathWithLines, parseCodeowners } from "./codeowners.ts";
import { projectDeclaredServices } from "./declared-projection.ts";
import { lookupFileOwner } from "./file-owner-lookup.ts";
import { type RepoFileRow, recordRepoFiles } from "./repo-file-store.ts";

const NOW = 1_700_000_000_000;
const ROOT = "/work/pay";
const NL = String.fromCharCode(10);

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
});
afterEach(() => db.close());

/** workspace `filesystem:<root>` --tracks_remote--> repo `<urn>` [--belongs_to--> service `<svc>`]. */
function track(urn: string | null, service?: string): void {
  const w = upsertGraphEntityNamespaced(db, {
    writer: "ownership",
    metadata: {},
    type: "workspace",
    externalId: `filesystem:${ROOT}`,
    label: ROOT,
    service: "filesystem",
  });
  if (urn === null) return;
  const r = upsertGraphEntityNamespaced(db, {
    writer: "ownership",
    metadata: {},
    type: "repo",
    externalId: urn,
    label: urn.slice(urn.indexOf(":") + 1),
    service: urn.slice(0, urn.indexOf(":")),
  });
  upsertGraphRelation(db, w, r, "tracks_remote", NOW);
  if (service !== undefined) {
    const s = upsertGraphEntityNamespaced(db, {
      writer: "ownership",
      metadata: {},
      type: "service",
      externalId: `service:${service}`,
      label: service,
      service: "nimbus",
    });
    upsertGraphRelation(db, r, s, "belongs_to", NOW);
  }
}

function row(
  path: string,
  status: RepoFileRow["status"],
  content: string | null = null,
): Omit<RepoFileRow, "repoUrn"> {
  return {
    path,
    status,
    content,
    sizeBytes: content?.length ?? null,
    detail: status === "error" ? "HTTP 500" : null,
    fetchedAt: NOW,
  };
}

function declareService(id: string, providerId: string): void {
  projectDeclaredServices(
    db,
    [
      {
        serviceId: id,
        repos: [{ provider: "github", providerId }],
        pagerdutyServices: [],
        deployWorkflowPattern: /^[Dd]eploy/,
        incidentWindowMinutes: DEFAULT_INCIDENT_WINDOW_MINUTES,
        excludePrLabels: DEFAULT_EXCLUDE_PR_LABELS,
        deployEnvironments: DEFAULT_DEPLOY_ENVIRONMENTS,
        severityP1Aliases: [],
        ...NO_INCIDENT_BINDINGS,
      },
    ],
    NOW,
  );
}

describe("repoUrnForRoot", () => {
  test("is the tracked repo's external id (the repo_file URN), not its label", () => {
    track("github:acme/pay");
    expect(repoUrnForRoot(db, ROOT)).toBe("github:acme/pay");
  });
  test("is null for a root with no remote", () => {
    track(null);
    expect(repoUrnForRoot(db, ROOT)).toBeNull();
  });
});

describe("lookupFileOwner", () => {
  test("found: the owners and the matching rule's line", () => {
    track("github:acme/pay");
    recordRepoFiles(db, "github:acme/pay", [
      row(".github/CODEOWNERS", "found", ["* @all", "/src/ @acme/payments @alice"].join(NL)),
    ]);
    expect(lookupFileOwner(db, ROOT, "src/a.ts")).toEqual({
      repoUrn: "github:acme/pay",
      relPath: "src/a.ts",
      codeowners: {
        status: "found",
        owners: ["@acme/payments", "@alice"],
        file: ".github/CODEOWNERS",
        line: 2,
        lines: [2],
      },
      service: null,
    });
  });

  test("found with [] when the matching rule has no owners", () => {
    track("github:acme/pay");
    recordRepoFiles(db, "github:acme/pay", [
      row("CODEOWNERS", "found", ["* @all", "/vendor/"].join(NL)),
    ]);
    expect(lookupFileOwner(db, ROOT, "vendor/x.js").codeowners).toEqual({
      status: "found",
      owners: [],
      file: "CODEOWNERS",
      line: 2,
      lines: [2],
    });
  });

  test("no_match when a CODEOWNERS exists and no rule matches", () => {
    track("github:acme/pay");
    recordRepoFiles(db, "github:acme/pay", [row("CODEOWNERS", "found", "/docs/ @d")]);
    expect(lookupFileOwner(db, ROOT, "src/a.ts").codeowners).toEqual({
      status: "no_match",
      file: "CODEOWNERS",
    });
  });

  test("no_file when fetched and every CODEOWNERS location is missing", () => {
    track("github:acme/pay");
    recordRepoFiles(db, "github:acme/pay", [
      row(".github/CODEOWNERS", "missing"),
      row("CODEOWNERS", "missing"),
      row("docs/CODEOWNERS", "missing"),
      row("catalog-info.yaml", "found", "x"),
    ]);
    expect(lookupFileOwner(db, ROOT, "a.ts").codeowners).toEqual({ status: "no_file" });
  });

  test("not_fetched when a declared service lists the repo and it has no repo_file rows", () => {
    declareService("pay", "acme/pay");
    track("github:acme/pay");
    expect(lookupFileOwner(db, ROOT, "a.ts").codeowners).toEqual({ status: "not_fetched" });
  });

  test("no_repo when the root tracks no remote", () => {
    track(null);
    expect(lookupFileOwner(db, ROOT, "a.ts")).toEqual({
      repoUrn: null,
      relPath: "a.ts",
      codeowners: { status: "no_repo" },
      service: null,
    });
  });

  test("unsupported_provider for a Bitbucket remote", () => {
    track("bitbucket:acme/pay");
    expect(lookupFileOwner(db, ROOT, "a.ts").codeowners).toEqual({
      status: "unsupported_provider",
    });
  });

  test("fetch_failed when every row is an error, with the detail", () => {
    track("github:acme/pay");
    recordRepoFiles(db, "github:acme/pay", [
      row("CODEOWNERS", "error"),
      row("catalog-info.yaml", "error"),
    ]);
    expect(lookupFileOwner(db, ROOT, "a.ts").codeowners).toEqual({
      status: "fetch_failed",
      detail: "HTTP 500",
    });
  });

  test("fetch_failed when the CODEOWNERS the forge reads is over the cap", () => {
    track("github:acme/pay");
    recordRepoFiles(db, "github:acme/pay", [
      { ...row(".github/CODEOWNERS", "over_cap"), sizeBytes: 99_999 },
      row("CODEOWNERS", "found", "* @root"),
    ]);
    expect(lookupFileOwner(db, ROOT, "a.ts").codeowners).toEqual({
      status: "fetch_failed",
      detail: "over the size cap",
    });
  });

  test("the service and its catalog-info owner", () => {
    declareService("pay", "acme/pay");
    track("github:acme/pay", "pay");
    recordRepoFiles(db, "github:acme/pay", [
      row(
        "catalog-info.yaml",
        "found",
        [
          "apiVersion: backstage.io/v1alpha1",
          "kind: Component",
          "metadata:",
          "  name: pay",
          "spec:",
          "  type: service",
          "  lifecycle: production",
          "  owner: payments-team",
        ].join(NL),
      ),
    ]);
    expect(lookupFileOwner(db, ROOT, "a.ts").service).toEqual({
      id: "pay",
      owners: [{ value: "payments-team", source: "catalog-info" }],
    });
  });

  test("a Windows-style relPath matches", () => {
    track("github:acme/pay");
    recordRepoFiles(db, "github:acme/pay", [row("CODEOWNERS", "found", "/src/ @a")]);
    const a = lookupFileOwner(db, ROOT, String.raw`src\a.ts`);
    expect(a.relPath).toBe("src/a.ts");
    expect(a.codeowners).toMatchObject({ status: "found", owners: ["@a"] });
  });

  test("a GitLab repo is read in GitLab's dialect", () => {
    track("gitlab:g/pay");
    recordRepoFiles(db, "gitlab:g/pay", [row("CODEOWNERS", "found", "internal/ @i")]);
    expect(lookupFileOwner(db, ROOT, "lib/internal/x.rb").codeowners).toMatchObject({
      status: "found",
      owners: ["@i"],
    });
  });
});

describe("ownersForPathWithLines", () => {
  test("a two-section GitLab file returns both lines, in section order", () => {
    const { rules } = parseCodeowners(["* @all", "[Docs] @docs", "*.md"].join(NL), "gitlab");
    expect(ownersForPathWithLines(rules, "a.md")).toEqual({
      owners: ["@all", "@docs"],
      lines: [1, 3],
      contributed: [true, true],
    });
  });

  test("an excluding section reports its exclusion line and contributes nothing", () => {
    const { rules } = parseCodeowners(
      ["* @all", "[Ruby]", "*.rb @r", "!vendor/"].join(NL),
      "gitlab",
    );
    expect(ownersForPathWithLines(rules, "vendor/a.rb")).toEqual({
      owners: ["@all"],
      lines: [1, 4],
      contributed: [true, false],
    });
  });
});

describe("final review fixes", () => {
  test("a directory is matched as a directory: a trailing-slash rule owns it", () => {
    track("github:acme/pay");
    recordRepoFiles(db, "github:acme/pay", [
      row("CODEOWNERS", "found", ["* @team", "/src/ @acme/payments"].join(NL)),
    ]);
    expect(lookupFileOwner(db, ROOT, "src", "directory").codeowners).toMatchObject({
      status: "found",
      owners: ["@acme/payments"],
      line: 2,
      lines: [2],
    });
  });

  test("a repo no declared service lists is not_bound, not not_fetched", () => {
    track("github:acme/tool");
    expect(lookupFileOwner(db, ROOT, "a.ts").codeowners).toEqual({ status: "not_bound" });
  });

  test("a repo bound to several services is ambiguous, never the first", () => {
    track("github:acme/mono", "alpha");
    const r = upsertGraphEntityNamespaced(db, {
      writer: "ownership",
      metadata: {},
      type: "repo",
      externalId: "github:acme/mono",
      label: "acme/mono",
      service: "github",
    });
    const s = upsertGraphEntityNamespaced(db, {
      writer: "ownership",
      metadata: {},
      type: "service",
      externalId: "service:beta",
      label: "beta",
      service: "nimbus",
    });
    upsertGraphRelation(db, r, s, "belongs_to", NOW);
    expect(lookupFileOwner(db, ROOT, "a.ts").service).toEqual({ ambiguous: ["alpha", "beta"] });
  });
});

describe("PR review fixes", () => {
  test("owners from two GitLab sections cite both contributing lines", () => {
    track("gitlab:g/pay");
    recordRepoFiles(db, "gitlab:g/pay", [
      row("CODEOWNERS", "found", ["* @all", "[Docs] @docs", "*.md"].join(NL)),
    ]);
    expect(lookupFileOwner(db, ROOT, "a.md").codeowners).toEqual({
      status: "found",
      owners: ["@all", "@docs"],
      file: "CODEOWNERS",
      line: 3,
      lines: [1, 3],
    });
  });
});
