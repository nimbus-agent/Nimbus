import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  DepsBumpAssessment,
  DepsPrAssessment,
  DepsUpdateBrief,
} from "../../../src/agents/_lib/deps-types.ts";
import { DEFAULT_NIMBUS_OWNERSHIP_TOML } from "../../../src/config/nimbus-toml.ts";
import {
  createStubVault,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "../../../src/connectors/connector-sync-test-helpers.ts";
import { createFilesystemV2Syncable } from "../../../src/connectors/filesystem-v2-sync.ts";
import { createSnykSyncable } from "../../../src/connectors/snyk-sync.ts";
import {
  botHit,
  HOUR,
  harness,
  installFakeGithub,
  iso,
  NOW,
  restoreFetch,
  route,
  search,
} from "../../../src/connectors/testing/github-bot-prs-harness.ts";
import { makeEgressSink } from "../../../src/egress/egress-ledger.ts";
import { buildDepsReadHandle } from "../../../src/engine/deps-read-executor.ts";
import type { PlannedAction } from "../../../src/engine/types.ts";
import {
  configMap,
  resolverFor,
  serviceConfig,
  writeCiRun,
} from "../../../src/incident/__fixtures__/index-writers.ts";
import { writePagerdutyIncident } from "../../../src/incident/__fixtures__/trigger-writers.ts";
import { assembleOne } from "../../../src/incident/assemble.ts";
import { LocalIndex } from "../../../src/index/local-index.ts";
import { dispatchAgentsRpc } from "../../../src/ipc/agents-rpc.ts";
import { runOwnershipPass } from "../../../src/ownership/ownership-pass.ts";
import { createDepsReadExecutorSlot } from "../../../src/platform/deps-read-executor-slot.ts";
import { projectDeclaredServices } from "../../../src/servicecatalog/declared-projection.ts";
import { createMockVault } from "../../../src/vault/mock.ts";
import { commitAll, git, initGitRepo } from "../../helpers/git-repo.ts";
import { rmDirWithRetry } from "../../helpers/rm-dir-with-retry.ts";

/**
 * `nimbus deps update` over rows of the real writers: the folder index, the ownership pass, the declared service, the
 * dependency-bot and Snyk syncs, a CI run and an assembled incident. No row is made by hand here, so a part of the
 * report that looks for something no writer stores stays empty and fails.
 */

const REPO = "acme/pay";
const HEAD = "c".repeat(40);
const MERGED_AT = NOW - 30 * 24 * HOUR;
const PAY = serviceConfig({ serviceId: "pay", repos: [{ provider: "github", providerId: REPO }] });

let dir = "";
let db: Database;

/** A checkout of the repository: one file imports lodash, and left-pad stands only in a nested package.json. */
function writeCheckout(): void {
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "packages", "web"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ dependencies: { lodash: "^4.17.20" } }),
  );
  writeFileSync(
    join(dir, "packages", "web", "package.json"),
    JSON.stringify({ devDependencies: { "left-pad": "^1.0.0" } }),
  );
  writeFileSync(
    join(dir, "src", "checkout.ts"),
    'import _ from "lodash";\nexport const total = (xs: number[]) => _.sum(xs);\n',
  );
  initGitRepo(dir, { name: "Dana", email: "dana@acme.example" });
  git(dir, "remote", "add", "origin", `https://github.com/${REPO}.git`);
  commitAll(dir, "checkout");
}

const json = (value: unknown): Response => new Response(JSON.stringify(value), { status: 200 });

const LEFT_PAD = {
  title: "Bump left-pad from 1.0.0 to 1.3.0",
  body: "Bumps [left-pad](https://github.com/left-pad/left-pad) from 1.0.0 to 1.3.0.",
  updated_at: iso(NOW - HOUR),
};
const PAST_LODASH = {
  title: "Bump lodash from 4.17.19 to 4.17.20",
  body: "Bumps [lodash](https://github.com/lodash/lodash) from 4.17.19 to 4.17.20.",
  state: "closed",
  updated_at: iso(MERGED_AT),
  pull_request: { url: "x", merged_at: iso(MERGED_AT) },
};

/** GitHub's record of an open bot pull request, which is where its head commit comes from. */
function pullRecord(number: number): Response {
  const { title, body } = botHit(REPO, number, number === 43 ? LEFT_PAD : {});
  return json({
    number,
    title,
    body,
    state: "open",
    merged: false,
    draft: false,
    user: { login: "dependabot[bot]" },
    head: { ref: `dependabot/npm_and_yarn/bump-${String(number)}`, sha: HEAD },
    created_at: iso(NOW - 24 * HOUR),
    updated_at: iso(NOW - HOUR),
    labels: [],
  });
}

function snykAnswer(url: string): Response {
  if (url.endsWith("/v1/orgs")) return json({ orgs: [{ id: "org1" }] });
  if (url.endsWith("/projects")) {
    const remoteRepoUrl = `https://github.com/${REPO}.git`;
    return json({
      projects: [{ id: "p1", name: REPO, origin: "github", type: "npm", remoteRepoUrl }],
    });
  }
  return json({
    issues: [
      {
        id: "SNYK-JS-LODASH-1",
        issueType: "vuln",
        pkgName: "lodash",
        pkgVersions: ["4.17.20"],
        isIgnored: false,
        issueData: {
          title: "Command injection",
          severity: "high",
          identifiers: { CVE: ["CVE-2026-0001"], CWE: ["CWE-77"] },
          disclosureTime: iso(NOW - 24 * HOUR),
        },
        fixInfo: { isFixable: true, fixedIn: ["4.17.21"] },
      },
    ],
  });
}

function answerRequests(): void {
  route(
    (repo, bot) =>
      search(
        bot === "dependabot"
          ? [
              botHit(repo, 42, { updated_at: iso(NOW - HOUR) }),
              botHit(repo, 43, LEFT_PAD),
              botHit(repo, 7, PAST_LODASH),
            ]
          : [],
      ),
    (url) => {
      if (url.startsWith("https://api.snyk.io/")) return snykAnswer(url);
      const pull = /\/pulls\/(\d+)$/.exec(url)?.[1];
      return pull === undefined ? new Response("{}", { status: 404 }) : pullRecord(Number(pull));
    },
  );
}

async function indexCheckout(): Promise<void> {
  const root = {
    path: dir,
    gitAware: true,
    codeIndex: true,
    dependencyGraph: true,
    mediaIndex: false,
    exclude: [".git"],
  };
  await createFilesystemV2Syncable({ roots: [root] }).sync(
    syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"),
    null,
  );
  await runOwnershipPass(db, {
    nowMs: NOW,
    roots: [dir],
    config: DEFAULT_NIMBUS_OWNERSHIP_TOML,
    serviceRepoUrns: new Map([["pay", [`github:${REPO}`]]]),
  });
}

/** An incident of the service, opened two hours after the earlier lodash update was merged. */
async function writeIncident(): Promise<void> {
  const openedAtMs = MERGED_AT + 2 * HOUR;
  const incident = writePagerdutyIncident(
    db,
    {
      id: "P1",
      title: "checkout outage",
      status: "resolved",
      openedAtMs,
      resolvedAtMs: openedAtMs + HOUR,
    },
    resolverFor(PAY),
  );
  await assembleOne({ db, loadServiceConfigs: () => configMap(PAY) }, incident, NOW);
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-deps-update-e2e-"));
  writeCheckout();
  installFakeGithub();
  answerRequests();
  const github = harness([REPO]);
  db = github.db;
  projectDeclaredServices(db, [PAY], NOW);
  await indexCheckout();
  await github.run(null, NOW);
  await createSnykSyncable({ ensureSnykMcpRunning: async () => {} }).sync(
    syncTestContext(db, createStubVault({ "snyk.token": "test" }), "snyk"),
    null,
  );
  writeCiRun(db, resolverFor(PAY), { repo: REPO, sha: HEAD, atMs: NOW - HOUR });
  await writeIncident();
}, 60_000);

afterAll(async () => {
  restoreFetch();
  db.close();
  await rmDirWithRetry(dir);
});

type Answer = { readonly brief: string; readonly findings: DepsUpdateBrief };

/** Asks the way the CLI does; `upstream` records each issue search that would leave the machine. */
async function depsUpdate(
  params: Record<string, unknown> = {},
): Promise<Answer & { readonly upstream: readonly PlannedAction[] }> {
  const upstream: PlannedAction[] = [];
  const depsRead = createDepsReadExecutorSlot();
  depsRead.bind(
    buildDepsReadHandle({
      localIndex: new LocalIndex(db),
      egressSink: makeEgressSink(db),
      dispatcher: {
        dispatch: async (action) => {
          upstream.push(action);
          return { total_count: 0, incomplete_results: false, items: [] };
        },
      },
      vault: createMockVault(),
    }),
  );
  const seen: { method: string; params: unknown }[] = [];
  await dispatchAgentsRpc("agents.depsUpdate", params, {
    db,
    depsRead,
    notify: (method, p) => seen.push({ method, params: p }),
    caller: { clientId: "c1", kind: "cli" },
  });
  const deadline = performance.now() + 15_000;
  while (seen.length === 0 && performance.now() < deadline) await Bun.sleep(10);
  expect(seen.map((s) => s.method)).toEqual(["depsUpdate.briefReady"]);
  return { ...(seen[0]?.params as Answer), upstream };
}

function only<T>(rows: readonly T[] | undefined): T {
  const [row] = rows ?? [];
  if (rows?.length !== 1 || row === undefined)
    throw new Error(`${String(rows?.length)} rows, not 1`);
  return row;
}

async function prOf(pkg: string): Promise<{ pr: DepsPrAssessment; bump: DepsBumpAssessment }> {
  const pr = only((await depsUpdate({ pkg, offline: true })).findings.prs);
  return { pr, bump: only(pr.bumps) };
}

describe("nimbus deps update, over rows of the real writers", () => {
  test("the open pull requests of the service's repository, and no merged one", async () => {
    const { findings } = await depsUpdate({ service: "pay", offline: true });
    expect(findings.prs.map((p) => p.number).toSorted((a, b) => a - b)).toEqual([42, 43]);
  });

  test("your code: the file that imports the package, with its owner", async () => {
    const { bump } = await prOf("lodash");
    expect(bump.imports).toMatchObject({
      status: "searched",
      scope: "linked",
      files: [{ repoRoot: dir, path: "src/checkout.ts", owner: "Dana" }],
    });
  });

  test("a package that no file imports: the manifest that declares it, with / on every system", async () => {
    const { bump } = await prOf("left-pad");
    expect(bump.imports).toMatchObject({ files: [], declaredIn: ["packages/web/package.json"] });
  });

  test("what it fixes, the CI of its commit, and the incident after the last update", async () => {
    const { pr, bump } = await prOf("lodash");
    expect(bump.fixes).toMatchObject({
      status: "matched",
      complete: true,
      fixed: [{ advisoryIds: ["CVE-2026-0001"], severity: "high", repoUrn: `github:${REPO}` }],
    });
    expect(pr.ci).toEqual({ state: "success", runs: 1, complete: true });
    expect(only(bump.history.past)).toMatchObject({
      number: 7,
      mergedAt: MERGED_AT,
      owningServices: ["pay"],
      incidents: [{ service: "pay", title: "checkout outage" }],
    });
  });

  test("one upstream search, in the repository that the pull request names, with one row in the egress record", async () => {
    const { upstream, findings } = await depsUpdate({ pkg: "lodash" });
    expect(findings.upstreamMode).toBe("live");
    expect(only(upstream)).toMatchObject({
      type: "github.deps.read",
      payload: { input: { owner: "lodash", repo: "lodash", text: "4.17.21" } },
    });
    expect(db.query("SELECT method, destination FROM egress_ledger").all()).toEqual([
      { method: "github.deps.read", destination: "github" },
    ]);
  });
});
