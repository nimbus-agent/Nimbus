/** Builds of Azure Pipelines beside GitHub's: a repository on GitHub may be built by either, or by both. */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { selectReviews } from "../agents/_lib/briefing-work.ts";
import { PULL_REQUEST_BUILD } from "../connectors/azure-devops/testing/build.ts";
import { storeBuild, storeManyBuilds } from "../connectors/azure-devops/testing/stored-build.ts";
import { annotateDeployment } from "../deployment/annotate.ts";
import type { DeploymentProvider } from "../deployment/types.ts";
import { computeDeployPreflight } from "../preflight/preflight.ts";
import { selectDeployments } from "./dora/deploys.ts";
import type { ServiceConfig } from "./dora-config.ts";
import { buildServiceIdentityResolver } from "./service-identity.ts";
import {
  baseConfig,
  freshDb,
  NOW,
  ONE_DAY,
  SINCE,
  setupDoraTests,
} from "./testing/dora.test-helpers.ts";

const { insertCiRun, insertItem, resetSeq } = setupDoraTests();
const HOUR = 3_600_000;
const T = NOW - 10 * ONE_DAY;
const SHA = "a".repeat(40);
const SHOP = baseConfig({ repos: [{ provider: "github", providerId: "acme/shop" }] });

let db: Database;
beforeEach(() => {
  db = freshDb();
  resetSeq();
});
afterEach(() => db.close());

const deploys = (cfg: ServiceConfig = baseConfig(), now = NOW, since = SINCE): string[] =>
  selectDeployments(db, cfg, now, since).map((d) => d.id);
const github = (at: number, sha = SHA, repo = "org/repo"): string =>
  insertCiRun(db, "github_actions", "Deploy", at, repo, sha);
const annotate = (provider: DeploymentProvider, at = T): string =>
  `deployment:${
    annotateDeployment(
      db,
      {
        service: "svc-test",
        provider,
        environment: "prod",
        sha: SHA,
        ref: "main",
        status: "success",
        started_at_ms: at,
      },
      NOW,
    ).external_id
  }`;

describe("deployments by Azure Pipelines", () => {
  test("count for a repository on GitHub, however the pipeline spells its name", () => {
    const build = storeBuild(db, { id: 1, at: T, repo: "Acme/Shop" });
    storeBuild(db, { id: 2, at: T, repo: "acme/other" });
    expect(deploys(SHOP)).toEqual([build]);
  });

  test("a build that checks a pull request deploys nothing", () => {
    const build = storeBuild(db, { id: 1, at: T, repo: "acme/shop" });
    storeBuild(db, { id: 2, at: T + 2 * HOUR, repo: "acme/shop", raw: PULL_REQUEST_BUILD });
    expect(deploys(SHOP)).toEqual([build]);
  });

  test("count for a repository in Azure Repos, and not for one of the same name on GitHub", () => {
    const code = {
      type: "TfsGit",
      name: "API",
      url: "https://dev.azure.com/acme/Payments/_git/API",
    };
    const build = storeBuild(db, { id: 1, at: T, raw: { repository: code } });
    storeBuild(db, { id: 2, at: T, repo: "payments/api" });
    const repos = [{ provider: "azure_devops", providerId: "acme/payments/api" }] as const;
    expect(deploys(baseConfig({ repos }))).toEqual([build]);
  });

  test("do not count when only a part of them succeeded, or when they failed", () => {
    storeBuild(db, { id: 1, at: T, result: "partiallySucceeded" });
    storeBuild(db, { id: 2, at: T, result: "failed" });
    expect(deploys()).toEqual([]);
  });

  test("a run of GitHub keeps its exact spelling", () => {
    github(T, SHA, "Acme/Shop");
    expect(deploys(SHOP)).toEqual([]);
  });
});

describe("one commit deployed by both", () => {
  test("within an hour is one deployment, the earlier of the two", () => {
    const build = storeBuild(db, { id: 1, at: T, repo: "Org/Repo" });
    github(T + HOUR);
    expect(deploys()).toEqual([build]);
  });

  test("more than an hour apart, of two commits, or by the same one twice are two", () => {
    storeBuild(db, { id: 1, at: T });
    github(T + HOUR + 1);
    expect(deploys()).toHaveLength(2);
    storeBuild(db, { id: 2, at: T - 5 * HOUR, sha: "b".repeat(40) });
    github(T - 5 * HOUR, "c".repeat(40));
    expect(deploys()).toHaveLength(4);
    storeBuild(db, { id: 3, at: T - 9 * HOUR, sha: "d".repeat(40) });
    storeBuild(db, { id: 4, at: T - 9 * HOUR, sha: "d".repeat(40) });
    expect(deploys()).toHaveLength(6);
  });

  test("each is in one pair, the nearest first", () => {
    const near = storeBuild(db, { id: 1, at: T });
    const run = github(T - 1000);
    const far = storeBuild(db, { id: 2, at: T + 0.5 * HOUR });
    expect(deploys()).toEqual([run, far]);
    expect(deploys()).not.toContain(near);
  });

  test("of two equally near, the pair that began earlier", () => {
    const before = storeBuild(db, { id: 1, at: T - 1000 });
    github(T);
    const after = storeBuild(db, { id: 2, at: T + 1000 });
    expect(new Set(deploys())).toEqual(new Set([before, after]));
  });

  test("at the same moment is one; two builds of that moment and one run are two", () => {
    github(T);
    storeBuild(db, { id: 1, at: T });
    expect(deploys()).toHaveLength(1);
    storeBuild(db, { id: 2, at: T });
    expect(deploys()).toHaveLength(2);
  });

  test("a run that names no commit is joined with nothing", () => {
    storeBuild(db, { id: 1, at: T });
    insertCiRun(db, "github_actions", "Deploy", T, "org/repo");
    expect(deploys()).toHaveLength(2);
  });

  test("on both sides of the window's beginning counts in the window of the earlier one", () => {
    const lo = NOW - ONE_DAY;
    const run = github(lo - 1000);
    storeBuild(db, { id: 1, at: lo + 1000 });
    expect(deploys(baseConfig(), NOW, ONE_DAY)).toEqual([]);
    expect(deploys(baseConfig(), lo, ONE_DAY)).toEqual([run]);
  });

  test.each(["github-actions", "other"] as const)(
    "and annotated as %s counts once, as the annotation",
    (provider) => {
      storeBuild(db, { id: 1, at: T });
      github(T + 1000);
      expect(deploys()).toHaveLength(1);
      const annotation = annotate(provider, T + 2000);
      expect(deploys()).toEqual([annotation]);
    },
  );

  test("an annotation without a known provider finds a build of Azure Pipelines alone", () => {
    storeBuild(db, { id: 1, at: T });
    const annotation = annotate("other");
    expect(deploys()).toEqual([annotation]);
  });
});

describe("the other readers", () => {
  const failing = (cfg: ServiceConfig = baseConfig()): string[] =>
    computeDeployPreflight(db, cfg, "main", NOW, 5).checks.failing_ci_runs.findings.map(
      (f) => f.id,
    );

  test("a failed build stops a deploy of its GitHub repository; one of a fork does not", () => {
    const build = storeBuild(db, { id: 1, at: T, result: "failed", repo: "Acme/Shop" });
    const trigger = {
      ...PULL_REQUEST_BUILD.triggerInfo,
      "pr.sourceBranch": "main",
      "pr.isFork": "True",
    };
    storeBuild(db, {
      id: 2,
      at: T,
      result: "failed",
      repo: "acme/shop",
      raw: { ...PULL_REQUEST_BUILD, triggerInfo: trigger, definition: { name: "Check" } },
    });
    expect(failing(SHOP)).toEqual([build]);
  });

  test("a failure is over when the pipeline succeeds under another spelling of the repository", () => {
    storeBuild(db, { id: 1, at: T, result: "failed", repo: "Org/Repo" });
    storeBuild(db, { id: 2, at: T + HOUR, repo: "org/repo" });
    expect(failing()).toEqual([]);
  });

  test("a failure is over when the pipeline succeeds in another folder or under a new name", () => {
    const pipeline = (name: string, path: string) => ({ definition: { id: 7, name, path } });
    storeBuild(db, { id: 1, at: T, result: "failed", raw: pipeline("Deploy", "\\Shop") });
    expect(failing()).toHaveLength(1);
    storeBuild(db, { id: 2, at: T + HOUR, raw: pipeline("Deploy shop", "\\Release") });
    expect(failing()).toEqual([]);
  });

  test("two pipelines of one name in two folders both count", () => {
    for (const [i, path] of ["\\Shop", "\\Admin"].entries()) {
      const definition = { id: i + 1, name: "Deploy", path };
      storeBuild(db, { id: i + 1, at: T + i, result: "failed", raw: { definition } });
    }
    expect(failing()).toHaveLength(2);
  });

  test("a build belongs to the service of its repository, on GitHub or in Azure Repos", () => {
    const resolve = buildServiceIdentityResolver(new Map([[SHOP.serviceId, SHOP]]));
    const row = (service: string, repo: string) =>
      resolve({ service, type: "ci_run", metadata: { repo } }).kind;
    expect(row("azure_devops", "Acme/Shop")).toBe("bound");
    expect(row("azure_devops", "acme/shop/shop")).toBe("unknown");
    expect(row("github_actions", "Acme/Shop")).toBe("unknown");
    expect(row("github", "acme/shop")).toBe("bound");
  });

  test("the briefing marks my open pull request with it", () => {
    storeBuild(db, { id: 1, at: T, result: "failed", repo: "Org/Repo" });
    const pr = insertItem(db, "github", "pr", "Mine", T, {
      repo: "org/repo",
      branch: "main",
      state: "open",
    });
    db.run(
      "INSERT INTO work_snapshot (service, relation, item_id, captured_at) VALUES ('github', 'authored_open', ?, ?)",
      [pr, NOW],
    );
    expect(selectReviews(db).authored.map((p) => p.ci)).toEqual(["failure"]);
    // However many builds there are of code that is in none of my pull requests.
    storeManyBuilds(db, 5_001, NOW);
    expect(selectReviews(db).authored.map((p) => p.ci)).toEqual(["failure"]);
  });
});
