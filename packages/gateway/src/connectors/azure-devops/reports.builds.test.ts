/** What the reports about a service say from Azure DevOps builds that the sync stored, and what they miss. */

import { afterEach, describe, expect, test } from "bun:test";
import { renderExcellence } from "../../agents/_lib/render.ts";
import { buildChangelogBrief } from "../../agents/changelog.ts";
import { runExcellence } from "../../agents/excellence.ts";
import {
  configMap,
  resolverFor,
  serviceConfig,
  writeDeployment,
} from "../../incident/__fixtures__/index-writers.ts";
import { changeLane } from "../../incident/lanes/change.ts";
import { radarReader } from "../../incident/radar-read.ts";
import { computeDoraMetrics } from "../../metrics/dora.ts";
import { computeStatsSeries } from "../../metrics/stats.ts";
import { computeDeployPreflight } from "../../preflight/preflight.ts";
import { buildStatuspageModel } from "../../statuspage/statuspage-model.ts";
import { setSchedulerCursor, upsertSchedulerRegistration } from "../../sync/scheduler-store.ts";
import { markSynced } from "../../testing/briefing-fixtures.ts";
import { AZURE_PULL_REQUEST_BUILD, azureCode } from "./testing/build.ts";
import { DAY, NOW, signInPage } from "./testing/fake-azure-devops.ts";
import { closeWorlds, PAY, world } from "./testing/world.ts";

afterEach(closeWorlds);

type World = ReturnType<typeof world>;
const HOUR = DAY / 24;
const API = azureCode("https://dev.azure.com/acme/Payments/_git/API");
const azure = serviceConfig({
  repos: [{ provider: "azure_devops", providerId: "acme/payments/api" }],
  deployWorkflowPattern: /^Deploy/,
});
const github = serviceConfig({
  repos: [{ provider: "github", providerId: "acme/shop" }],
  deployWorkflowPattern: /^Deploy/,
});
const NO_RIGHT = "Azure DevOps: the token lacks Build (Read), so no builds are read.";
const IF_IT_BUILDS =
  "Azure DevOps: if it builds acme/shop, those builds are missing here: the token lacks Build (Read).";

async function synced(w: World): Promise<World> {
  await w.run();
  markSynced(w.db, "azure_devops", NOW);
  upsertSchedulerRegistration(w.db, "azure_devops", 900_000, NOW, false);
  setSchedulerCursor(w.db, "azure_devops", w.cursor ?? "");
  return w;
}

async function withoutRight(w: World = world()): Promise<World> {
  w.azure.ci.status = 401;
  return await synced(w);
}

const dora = (w: World, cfg = azure) => computeDoraMetrics(w.db, cfg, NOW, 7 * DAY).metrics;
const checks = (w: World, cfg = azure) => computeDeployPreflight(w.db, cfg, "main", NOW, 5);
const pageGaps = (w: World, cfg = azure): string =>
  buildStatuspageModel(w.db, { nowMs: NOW, serviceConfigs: configMap(cfg) }).gaps.join("\n");

describe("numbers made of builds", () => {
  test("a deployment counts and a failed build shows, without a word when all was read", async () => {
    const w = world();
    w.azure.ci.put(1, PAY.id, API);
    w.azure.ci.put(2, PAY.id, { ...API, definition: { name: "Check" }, result: "failed" });
    await synced(w);
    expect(dora(w).deployment_frequency).toMatchObject({ sample: 1 });
    expect(checks(w).checks.failing_ci_runs.count).toBe(1);
    expect(JSON.stringify([dora(w), checks(w)])).not.toContain("Azure DevOps:");
  });

  test.each([
    ["in Azure Repos", azure, NO_RIGHT],
    ["on GitHub", github, IF_IT_BUILDS],
  ])(
    "a token without the right, for code %s: each says so, and the verdict stands",
    async (_n, cfg, note) => {
      const w = await withoutRight();
      const { deployment_frequency, change_failure_rate, lead_time_for_changes, mttr } = dora(
        w,
        cfg,
      );
      for (const metric of [deployment_frequency, change_failure_rate, lead_time_for_changes]) {
        expect(metric.note).toBe(note);
      }
      expect(mttr).not.toHaveProperty("note");
      expect(checks(w, cfg).checks.failing_ci_runs.note).toBe(note);
      expect(checks(w, cfg).checks.merge_conflicts).not.toHaveProperty("note");
      expect(checks(w, cfg).verdict).toBe("ok");
      const series = (metric: "deployment-frequency" | "pr-merges") =>
        computeStatsSeries(w.db, cfg, metric, NOW, 2 * DAY, DAY).points.map((p) => p.note);
      expect(series("deployment-frequency")).toEqual([note, note]);
      expect(series("pr-merges")).toEqual([undefined, undefined]);
    },
  );

  test("the page to publish says it only for code in Azure Repos, and names nothing", async () => {
    const w = await withoutRight();
    expect(pageGaps(w)).toContain("may be incomplete: not all of its builds could be read.");
    expect(pageGaps(w)).not.toContain("Build (Read)");
    expect(pageGaps(w, github)).not.toContain("incomplete");
  });

  test("and of the lead time only what is missing: the builds, or both", async () => {
    const lead = `The lead time of "${azure.serviceId}" may be incomplete: not all of its`;
    expect(pageGaps(await withoutRight())).toContain(`${lead} builds could be read.`);
    const w = world();
    w.azure.intercept = (c) => (c.path.includes("/git/") ? signInPage() : undefined);
    expect(pageGaps(await withoutRight(w))).toContain(
      `${lead} pull requests and builds could be read.`,
    );
  });

  test("nor when only the code on GitHub may miss a build", async () => {
    const w = world();
    w.azure.intercept = (c) =>
      c.path.startsWith("p-web/_apis/build/") ? Response.json({}, { status: 500 }) : undefined;
    await synced(w);
    const both = serviceConfig({ repos: [...azure.repos, ...github.repos] });
    expect(dora(w, both).deployment_frequency.note).toContain("if it builds acme/shop");
    expect(pageGaps(w, both)).not.toContain("incomplete");
  });
});

describe("reports", () => {
  test("the changelog lists a deployment, and not the check of a pull request", async () => {
    const w = world();
    w.azure.ci.put(1, PAY.id, API);
    w.azure.ci.put(2, PAY.id, { ...API, ...AZURE_PULL_REQUEST_BUILD });
    await synced(w);
    const { deployments } = buildChangelogBrief({
      db: w.db,
      nowMs: NOW,
      lookbackMs: 7 * DAY,
      scope: { kind: "all" },
      deployPattern: /deploy/i,
      startedAtMs: performance.now(),
    });
    expect(deployments.map((d) => d.id)).toEqual(["azure_devops:p-pay/build-1"]);
  });

  test("the changelog of everything, and of one service", async () => {
    const w = await withoutRight();
    const gaps = (cfg?: typeof azure): string[] =>
      buildChangelogBrief({
        db: w.db,
        nowMs: NOW,
        lookbackMs: 7 * DAY,
        scope: cfg === undefined ? { kind: "all" } : { kind: "service", cfg },
        deployPattern: /deploy/i,
        startedAtMs: performance.now(),
      }).gaps.map((g) => g.detail);
    expect(gaps()).toContain(NO_RIGHT);
    expect(gaps(azure)).toContain(NO_RIGHT);
    expect(gaps(github)).toContain(IF_IT_BUILDS);
  });

  test("the excellence brief", async () => {
    const w = await withoutRight();
    const brief = await runExcellence({}, {
      db: w.db,
      sessionId: "s",
      serviceConfigs: [azure],
      staleAfterDays: 90,
      now: () => NOW,
    } as never);
    expect(renderExcellence(brief)).toContain(NO_RIGHT);
  });

  test("an incident's record is made of pull requests, so it says nothing of builds", async () => {
    const w = await withoutRight();
    writeDeployment(w.db, resolverFor(azure), { sha: "c".repeat(40), startedAtMs: NOW - HOUR });
    const input = { cfg: azure, configs: configMap(azure), openedAtMs: NOW };
    const { gaps } = changeLane(w.db, { ...input, triggerItemId: "pagerduty:x" });
    expect(gaps.map((g) => g.detail).join()).not.toContain("Azure DevOps");
  });
});

describe("the radar's last successful build", () => {
  const last = (w: World, cfg = azure) =>
    radarReader(
      w.db,
      configMap(cfg),
    )({ key: "k", kind: "ci_success", service: cfg.serviceId, type: null, maxGapMs: HOUR });

  test("is known when all was read", async () => {
    const w = world();
    w.azure.ci.put(1, PAY.id, API);
    expect(last(await synced(w))).toMatchObject({ known: true, atMs: expect.any(Number) });
  });

  test("is not known without the right, although an old one is stored; for GitHub it stays known", async () => {
    const w = world();
    w.azure.ci.put(1, PAY.id, API);
    await w.run();
    await withoutRight(w);
    expect(last(w)).toEqual({ known: false });
    expect(last(w, github)).toEqual({ known: true, atMs: null });
  });
});
