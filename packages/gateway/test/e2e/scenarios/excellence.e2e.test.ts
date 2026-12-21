import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { emitExcellenceBrief } from "../../../src/agents/excellence.ts";
import { extractPrMetadataForIndex } from "../../../src/connectors/github-sync.ts";
import { upsertIndexedItem } from "../../../src/index/item-store.ts";
import { LocalIndex } from "../../../src/index/local-index.ts";
import { NO_INCIDENT_BINDINGS, type ServiceConfig } from "../../../src/metrics/dora-config.ts";
import { projectDeclaredServices } from "../../../src/servicecatalog/declared-projection.ts";

const NOW = Date.now();
const DAY = 86_400_000;

function cfg(id: string, repo: string): ServiceConfig {
  return {
    serviceId: id,
    repos: [{ provider: "github", providerId: repo }],
    pagerdutyServices: [],
    deployWorkflowPattern: /^[Dd]eploy/,
    incidentWindowMinutes: 60,
    excludePrLabels: [],
    deployEnvironments: ["prod"],
    severityP1Aliases: [],
    ...NO_INCIDENT_BINDINGS,
  };
}

describe("nimbus excellence (e2e, in-process)", () => {
  test("seeded index -> brief: the active service ranks, every section renders, the lanes that cannot be measured say why; one briefReady and no HITL", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const configs = [cfg("payments", "acme/payments"), cfg("web", "acme/web")];
    projectDeclaredServices(db, configs, NOW);
    upsertIndexedItem(db, {
      service: "github",
      type: "pr",
      externalId: "acme/payments#900",
      title: "Ship faster retry backoff",
      modifiedAt: NOW - DAY,
      syncedAt: NOW,
      metadata: extractPrMetadataForIndex(
        "acme/payments",
        {
          number: 900,
          state: "closed",
          merged: true,
          merged_at: new Date(NOW - DAY).toISOString(),
        },
        NOW,
      ),
    });

    const seen: Array<{ method: string; params: unknown }> = [];
    const result = await emitExcellenceBrief(
      {},
      {
        db,
        serviceConfigs: configs,
        staleAfterDays: 90,
        sessionId: "e2e-excellence-1",
        notify: (method, params) => seen.push({ method, params }),
        // What the IPC handler hands over for the owner's CLI or desktop app (X1).
        security: { loadProjectRepos: () => ({}) },
      },
    );
    expect(result).toEqual({ sessionId: "e2e-excellence-1" });
    const deadline = performance.now() + 5_000;
    while (performance.now() < deadline && seen.length === 0) {
      await new Promise<void>((r) => setTimeout(r, 20));
    }
    expect(seen.map((s) => s.method)).toEqual(["excellence.briefReady"]);
    const brief = (seen[0]?.params as { brief: string } | undefined)?.brief ?? "";

    for (const heading of [
      "# Excellence · all declared services",
      "## Services",
      "## Recent change",
      "## DORA",
      "## Flags",
      "## Incidents",
      "## Security",
    ]) {
      expect(brief).toContain(heading);
    }
    expect(brief).toContain("1. payments — 1 merged PRs");
    expect(brief).toContain("web — no merged PRs or deploys recorded in the window");
    expect(brief).toContain("- payments — time to restore: not measured (no_pagerduty_mapping)");
    expect(brief).toContain("1. payments — 1 merged PRs, 0 deploys (no_deployment_data)");
    expect(brief).toContain("no feature flags are bound to these services");
    expect(brief).toContain("- payments — no incident bindings");
    expect(brief.indexOf("## Security")).toBeGreaterThan(brief.indexOf("## Incidents"));
    expect(brief).toContain("- payments — no scanner data: no finding of any status");
    expect(brief).toContain("- web — no scanner data: no finding of any status");
  });

  test("zero HITL actions fired (structural)", () => {
    for (const f of [
      "agents/excellence.ts",
      "agents/_lib/excellence-queries.ts",
      "agents/_lib/excellence-security.ts",
    ]) {
      const source = readFileSync(resolve(__dirname, "../../../src", f), "utf8");
      expect(source).not.toContain("ToolExecutor");
      expect(source).not.toContain("HITL_REQUIRED");
    }
  });
});
