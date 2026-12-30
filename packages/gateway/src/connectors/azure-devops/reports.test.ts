/** What the reports about a service say from Azure DevOps pull requests that the sync stored, and what they miss. */

import { afterEach, describe, expect, test } from "bun:test";
import { renderExcellence } from "../../agents/_lib/render.ts";
import { buildChangelogBrief } from "../../agents/changelog.ts";
import { runExcellence } from "../../agents/excellence.ts";
import { build as standup } from "../../agents/testing/standup.test-helpers.ts";
import {
  configMap,
  resolverFor,
  serviceConfig,
  writeDeployment,
} from "../../incident/__fixtures__/index-writers.ts";
import { changeLane } from "../../incident/lanes/change.ts";
import { leadTimeForChanges } from "../../metrics/dora.ts";
import { computeStatsSeries } from "../../metrics/stats.ts";
import { computeDeployPreflight } from "../../preflight/preflight.ts";
import { buildStatuspageModel } from "../../statuspage/statuspage-model.ts";
import { setSchedulerCursor, upsertSchedulerRegistration } from "../../sync/scheduler-store.ts";
import { markSynced } from "../../testing/briefing-fixtures.ts";
import { DAY, NOW, signInPage } from "./testing/fake-azure-devops.ts";
import { closeWorlds, PAY, WEB, world } from "./testing/world.ts";

afterEach(closeWorlds);

/** The page the owner publishes: its gap lines, which may name no repository. */
const pageGaps = (w: World): readonly string[] =>
  buildStatuspageModel(w.db, { nowMs: NOW, serviceConfigs: new Map([[cfg.serviceId, cfg]]) }).gaps;

const HOUR = DAY / 24;
const SHA = "c".repeat(40);
const cfg = serviceConfig({
  repos: [{ provider: "azure_devops", providerId: "acme/payments/api" }],
});
const github = serviceConfig({ repos: [{ provider: "github", providerId: "acme/api" }] });
const merged = {
  status: "completed",
  closedDate: new Date(NOW - 3 * HOUR).toISOString(),
  lastMergeCommit: { commitId: SHA },
};
const NO_RIGHT = "Azure DevOps: the token lacks Code (Read), so no pull requests are read.";

type World = ReturnType<typeof world>;

async function synced(w: World): Promise<World> {
  await w.run();
  markSynced(w.db, "azure_devops", NOW);
  upsertSchedulerRegistration(w.db, "azure_devops", 900_000, NOW, false);
  setSchedulerCursor(w.db, "azure_devops", w.cursor ?? "");
  return w;
}

async function withoutRight(): Promise<World> {
  const w = world();
  w.azure.intercept = (c) => (c.path.includes("/git/") ? signInPage() : undefined);
  return await synced(w);
}

const conflicts = (w: World, service = cfg) =>
  computeDeployPreflight(w.db, service, "main", NOW, 5).checks.merge_conflicts;
const leadTime = (w: World, service = cfg) => leadTimeForChanges(w.db, service, NOW, 7 * DAY);
const merges = (w: World, service = cfg) =>
  computeStatsSeries(w.db, service, "pr-merges", NOW, 2 * DAY, DAY).points;

describe("a service with a repository in Azure Repos", () => {
  test("the page to publish says that its lead time may be incomplete, and names nothing", async () => {
    const line = `The lead time of "${cfg.serviceId}" may be incomplete: not all of its pull requests and builds could be read.`;
    expect(pageGaps(await withoutRight())).toContain(line);
    expect(pageGaps(await synced(world())).join()).not.toContain("incomplete");
  });

  test("a conflict shows before a deploy", async () => {
    const w = world();
    w.azure.pull(1, PAY.id, { mergeStatus: "conflicts" });
    w.azure.pull(2, WEB.id, { mergeStatus: "conflicts" });
    const { count, findings, gap, ...rest } = conflicts(await synced(w));
    expect([count, findings.map((f) => f.number), gap]).toEqual([1, [1], null]);
    expect(rest).toEqual({});
  });

  test("a merged one counts, another repository's does not", async () => {
    const w = world();
    w.azure.pull(1, PAY.id, merged);
    w.azure.pull(2, WEB.id, merged);
    const points = merges(await synced(w));
    expect(points.map((p) => p.value)).toEqual([null, 1]);
    expect(points.some((p) => "note" in p)).toBe(false);
  });

  test("the lead time of a merged one is measured", async () => {
    const w = world();
    w.azure.pull(1, PAY.id, merged);
    await synced(w);
    writeDeployment(w.db, resolverFor(cfg), { sha: SHA, startedAtMs: NOW - HOUR });
    expect(leadTime(w)).toEqual({
      value: 2 * 3600,
      unit: "seconds_median",
      sample: 1,
      gap: "low_sample",
    });
  });

  test("a token without the right: every number says so, and the verdict does not change", async () => {
    const w = await withoutRight();
    expect(conflicts(w)).toMatchObject({ count: 0, note: NO_RIGHT });
    expect(computeDeployPreflight(w.db, cfg, "main", NOW, 5).verdict).toBe("ok");
    expect(leadTime(w)).toMatchObject({ value: null, note: NO_RIGHT });
    expect(merges(w).map((p) => p.note)).toEqual([NO_RIGHT, NO_RIGHT]);
  });

  test("a service on GitHub is not told of it", async () => {
    const w = await withoutRight();
    expect(conflicts(w, github)).not.toHaveProperty("note");
    expect(leadTime(w, github)).not.toHaveProperty("note");
    expect(merges(w, github)[0]).not.toHaveProperty("note");
  });

  test("an incident's record says why it names no pull request, but nothing that passes", async () => {
    const gapsOf = (w: World): string[] => {
      writeDeployment(w.db, resolverFor(cfg), { sha: SHA, startedAtMs: NOW - HOUR });
      const input = {
        cfg,
        configs: configMap(cfg),
        triggerItemId: "pagerduty:x",
        openedAtMs: NOW,
      };
      return changeLane(w.db, input).gaps.map((g) => g.detail);
    };
    expect(gapsOf(await withoutRight())).toContain(NO_RIGHT);
    const failing = world();
    failing.azure.intercept = (c) =>
      c.path.includes("/git/") ? Response.json({}, { status: 500 }) : undefined;
    expect(gapsOf(await synced(failing)).join()).not.toContain("Azure DevOps");
  });
});

describe("reports over everything", () => {
  const changelog = (w: World, service?: typeof cfg): string[] =>
    buildChangelogBrief({
      db: w.db,
      nowMs: NOW,
      lookbackMs: 7 * DAY,
      scope: service === undefined ? { kind: "all" } : { kind: "service", cfg: service },
      deployPattern: /deploy/i,
      startedAtMs: performance.now(),
    }).gaps.map((g) => g.detail);

  test("the changelog", async () => {
    const w = await withoutRight();
    expect(changelog(w)).toContain(NO_RIGHT);
    expect(changelog(w, cfg)).toContain(NO_RIGHT);
    expect(changelog(w, github)).not.toContain(NO_RIGHT);
  });

  test("the excellence brief", async () => {
    const w = await withoutRight();
    const excellence = async (service: typeof cfg): Promise<string> =>
      renderExcellence(
        await runExcellence({}, {
          db: w.db,
          sessionId: "s",
          serviceConfigs: [service],
          staleAfterDays: 90,
          now: () => NOW,
        } as never),
      );
    expect(await excellence(cfg)).toContain(NO_RIGHT);
    expect(await excellence(github)).not.toContain(NO_RIGHT);
  });

  test("the standup", async () => {
    const w = await withoutRight();
    expect(standup({ db: w.db }).gaps.map((g) => g.detail)).toContain(NO_RIGHT);
  });
});
