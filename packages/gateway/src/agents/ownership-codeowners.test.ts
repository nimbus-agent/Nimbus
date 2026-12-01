import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import { DEFAULT_NIMBUS_OWNERSHIP_TOML } from "../config/nimbus-toml.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import {
  DEFAULT_DEPLOY_ENVIRONMENTS,
  DEFAULT_EXCLUDE_PR_LABELS,
  DEFAULT_INCIDENT_WINDOW_MINUTES,
  NO_INCIDENT_BINDINGS,
} from "../metrics/dora-config.ts";
import { runOwnershipPass } from "../ownership/ownership-pass.ts";
import { projectDeclaredServices } from "../servicecatalog/declared-projection.ts";
import type { CodeownersAnswer } from "../servicecatalog/file-owner-lookup.ts";
import { recordRepoFiles } from "../servicecatalog/repo-file-store.ts";
import type { OwnershipBrief } from "./_lib/ownership-types.ts";
import { codeownersLine, renderOwnership } from "./_lib/render/ownership.ts";
import { runOwnership } from "./ownership.ts";

const NOW = 1_800_000_000_000;
const ROOT = "/repo/alpha";
const URN = "github:acme/api";
const NL = String.fromCharCode(10);
let d: Database;

beforeEach(() => {
  d = new Database(":memory:");
  runIndexedSchemaMigrations(d, CURRENT_SCHEMA_VERSION);
});

const ctx = () => ({ db: d, roots: [ROOT], notify: () => {}, sessionId: "s1" });
const alwaysExists = (): boolean => true;

function fakeSpawn(): typeof Bun.spawn {
  return ((cmd: string[]) => ({
    exited: Promise.resolve(0),
    stdout: new Response(cmd.includes("get-url") ? "git@github.com:acme/api.git" : "origin\n").body,
  })) as unknown as typeof Bun.spawn;
}

/** `src/a.ts` blamed, the root tracking github:acme/api, bound to the declared service `checkout`. */
async function seed(codeowners: string | null): Promise<void> {
  d.run(
    `INSERT INTO git_blame_line
       (repo_root, file_path, line_no, commit_sha, author_name, author_email, author_time_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [ROOT, "src/a.ts", 1, "sha1", "Ann", "a@x.com", NOW - 86_400_000],
  );
  projectDeclaredServices(
    d,
    [
      {
        serviceId: "checkout",
        repos: [{ provider: "github", providerId: "acme/api" }],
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
  await runOwnershipPass(d, {
    nowMs: NOW,
    roots: [ROOT],
    config: { ...DEFAULT_NIMBUS_OWNERSHIP_TOML, ignoreGlobs: [] },
    serviceRepoUrns: new Map([["checkout", [URN]]]),
    spawn: fakeSpawn(),
  });
  if (codeowners !== null) {
    recordRepoFiles(d, URN, [
      {
        path: ".github/CODEOWNERS",
        status: "found",
        content: codeowners,
        sizeBytes: codeowners.length,
        detail: null,
        fetchedAt: NOW,
      },
    ]);
  }
}

describe("CODEOWNERS in nimbus owners", () => {
  test("a path with a fetched CODEOWNERS gets the found answer and a rendered section", async () => {
    await seed(["* @team", "/src/ @acme/payments @alice"].join(NL));
    const brief = await runOwnership({ path: "src/a.ts" }, ctx(), alwaysExists);
    expect(brief.codeowners).toEqual({
      status: "found",
      owners: ["@acme/payments", "@alice"],
      file: ".github/CODEOWNERS",
      line: 2,
      lines: [2],
    });
    const text = renderOwnership(brief);
    expect(text).toContain("### CODEOWNERS — .github/CODEOWNERS");
    expect(text).toContain("@acme/payments, @alice (CODEOWNERS line 2)");
    expect(text.indexOf("### CODEOWNERS")).toBeGreaterThan(text.indexOf("### Owners"));
    expect(brief.service).toMatchObject({ id: "checkout" });
  });

  test("a path whose repo files are not fetched says so", async () => {
    await seed(null);
    const brief = await runOwnership({ path: "src/a.ts" }, ctx(), alwaysExists);
    expect(brief.codeowners).toEqual({ status: "not_fetched" });
    expect(renderOwnership(brief)).toContain(
      "not fetched yet (the GitHub or GitLab sync fetches it)",
    );
  });

  test("a service query gets no CODEOWNERS answer and the service's owners", async () => {
    await seed("* @team");
    const brief = await runOwnership({ service: "Checkout" }, ctx(), alwaysExists);
    expect(brief.codeowners).toBeNull();
    expect(brief.service).toEqual({
      id: "checkout",
      owners: [{ value: "@team", source: "CODEOWNERS" }],
    });
    expect(renderOwnership(brief)).toContain(
      "### Rolls up to service: checkout — owner @team (CODEOWNERS)",
    );
  });

  test("a summary query has neither", async () => {
    await seed("* @team");
    const brief = await runOwnership({}, ctx(), alwaysExists);
    expect(brief.codeowners).toBeNull();
    expect(brief.service).toBeNull();
  });

  test("the gap note says CODEOWNERS is not factored into the ranking, not that it is absent", async () => {
    await seed(null);
    const brief = await runOwnership({ path: "src/a.ts" }, ctx(), alwaysExists);
    const note = brief.gaps.find((g) => g.detail.startsWith("Blame measures"))?.detail ?? "";
    expect(note).toBe(
      "Blame measures who wrote lines, not who is accountable. CODEOWNERS and on-call rotations " +
        "are not factored into this ranking (CODEOWNERS is shown separately when indexed), and " +
        "reviewer data (`reviewed` edges from GitHub PR reviews) is not either — so this is " +
        "authorship-derived ownership.",
    );
    expect(note).not.toContain("There is no CODEOWNERS");
  });
});

describe("codeownersLine (pinned)", () => {
  test.each([
    [
      { status: "found", owners: ["@acme/payments", "@alice"], file: "CODEOWNERS", line: 12 },
      "@acme/payments, @alice (CODEOWNERS line 12)",
    ],
    [
      { status: "found", owners: [], file: "CODEOWNERS", line: 12 },
      "explicitly unowned (CODEOWNERS line 12)",
    ],
    [{ status: "no_match", file: "CODEOWNERS" }, "no rule in CODEOWNERS matches this path"],
    [{ status: "no_file" }, "the repository has no CODEOWNERS"],
    [{ status: "not_fetched" }, "not fetched yet (the GitHub or GitLab sync fetches it)"],
    [{ status: "fetch_failed", detail: "HTTP 500" }, "could not be fetched: HTTP 500"],
    [{ status: "unsupported_provider" }, "CODEOWNERS is fetched only from GitHub and GitLab"],
    [
      { status: "no_repo" },
      "no GitHub or GitLab repository is known for this root (the ownership pass binds an origin of the form owner/name)",
    ],
    [
      { status: "not_bound" },
      "not fetched: CODEOWNERS is fetched only for repositories a declared service lists",
    ],
  ] as [CodeownersAnswer, string][])("%o", (answer, line) => {
    expect(codeownersLine(answer)).toBe(line);
  });
});

describe("the service line", () => {
  const base = (service: OwnershipBrief["service"]): OwnershipBrief => ({
    kind: "ownership",
    agentVersion: 1,
    generatedAt: NOW,
    latencyMs: 0,
    gaps: [],
    query: { path: null, service: "pay", itemUrl: null },
    target: null,
    parentDirectory: null,
    service,
    codeowners: null,
    coverage: {
      lastPassAt: null,
      lastDurationMs: 0,
      rootsTotal: 0,
      rootsCovered: 0,
      rootsWithRemote: 0,
      filesCovered: 0,
      filesExcluded: 0,
      servicesBound: 0,
      ownersEmitted: 0,
      entitiesReaped: 0,
    },
  });

  test("no owners is the bare line; several are listed with their sources", () => {
    expect(renderOwnership(base({ id: "pay", owners: [] }))).toContain(
      `### Rolls up to service: pay${NL}`,
    );
    expect(
      renderOwnership(
        base({
          id: "pay",
          owners: [
            { value: "group:default/payments-team", source: "catalog-info" },
            { value: "@sre", source: "CODEOWNERS" },
          ],
        }),
      ),
    ).toContain(
      "### Rolls up to service: pay — owners group:default/payments-team (catalog-info), @sre (CODEOWNERS)",
    );
  });
});

describe("final review fixes (render)", () => {
  test("an ambiguous service lists the candidates", () => {
    const brief = {
      kind: "ownership",
      agentVersion: 1,
      generatedAt: NOW,
      latencyMs: 0,
      gaps: [],
      query: { path: "a.ts", service: null, itemUrl: null },
      target: null,
      parentDirectory: null,
      service: { ambiguous: ["alpha", "beta"] },
      codeowners: null,
      coverage: {
        lastPassAt: null,
        lastDurationMs: 0,
        rootsTotal: 0,
        rootsCovered: 0,
        rootsWithRemote: 0,
        filesCovered: 0,
        filesExcluded: 0,
        servicesBound: 0,
        ownersEmitted: 0,
        entitiesReaped: 0,
      },
    } as const satisfies OwnershipBrief;
    expect(renderOwnership(brief)).toContain(
      "### Rolls up to one of several services: alpha, beta (the repository is bound to more than one)",
    );
  });
});

describe("PR review fixes (owners)", () => {
  test("a file with no blame entity is still matched as a file (filesystem kind)", async () => {
    await seed(["* @all", "/src/* @payments"].join(NL));
    const brief = await runOwnership(
      { path: "src/new.ts" },
      ctx(),
      alwaysExists,
      (p) => !p.endsWith(".ts"),
    );
    expect(brief.codeowners).toMatchObject({ status: "found", owners: ["@payments"] });
  });

  test("several contributing lines render as lines", () => {
    expect(
      codeownersLine({
        status: "found",
        owners: ["@all", "@docs"],
        file: "CODEOWNERS",
        line: 3,
        lines: [1, 3],
      }),
    ).toBe("@all, @docs (CODEOWNERS lines 1, 3)");
  });
});
