import type { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { extractPrMetadataForIndex } from "../../../src/connectors/github-sync.ts";
import { deploymentFrequency, leadTimeForChanges } from "../../../src/metrics/dora.ts";
import { cfg, NOW, seedCiRun, setupDoraMetrics, WINDOW } from "./dora.test-helpers.ts";

type SeedPrOpts = {
  service: string;
  repo?: string;
  project?: string;
  merged: boolean;
  mergedAt?: number;
  mergeCommitSha?: string;
  labels?: readonly string[];
  modifiedAt: number;
};

function seedPr(db: Database, id: string, opts: SeedPrOpts): void {
  // Real GitHub PR mapper over the equivalent API payload (the only PR service these tests seed).
  const meta = extractPrMetadataForIndex(
    opts.repo ?? "",
    {
      number: 1,
      state: opts.merged ? "closed" : "open",
      merged: opts.merged,
      labels: [...(opts.labels ?? [])],
      ...(opts.mergedAt === undefined ? {} : { merged_at: new Date(opts.mergedAt).toISOString() }),
      ...(opts.mergeCommitSha === undefined ? {} : { merge_commit_sha: opts.mergeCommitSha }),
    },
    opts.modifiedAt,
  );
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url,
                       modified_at, author_id, metadata, synced_at, pinned)
     VALUES (?, ?, 'pr', ?, 'PR', '', NULL, NULL, ?, NULL, ?, ?, 0)`,
    [id, opts.service, id, opts.modifiedAt, JSON.stringify(meta), opts.modifiedAt],
  );
}
describe("DORA metrics calculators", () => {
  const suite = setupDoraMetrics();

  describe("deploymentFrequency", () => {
    it("counts only successful deploys matching the regex on a matching repo", () => {
      for (let i = 0; i < 5; i++) {
        seedCiRun(suite.db, `gha-${i}`, {
          service: "github_actions",
          title: "Deploy production",
          conclusion: "success",
          repo: "nimbus-agent/payments",
          headSha: `sha-${i}`,
          modifiedAt: NOW - (i + 1) * 86_400_000,
        });
      }
      seedCiRun(suite.db, "gha-fail", {
        service: "github_actions",
        title: "Deploy production",
        conclusion: "failure",
        repo: "nimbus-agent/payments",
        modifiedAt: NOW - 86_400_000,
      });
      seedCiRun(suite.db, "gha-ci", {
        service: "github_actions",
        title: "CI lint",
        conclusion: "success",
        repo: "nimbus-agent/payments",
        modifiedAt: NOW - 86_400_000,
      });
      seedCiRun(suite.db, "gha-other", {
        service: "github_actions",
        title: "Deploy production",
        conclusion: "success",
        repo: "someone-else/other",
        modifiedAt: NOW - 86_400_000,
      });
      const m = deploymentFrequency(suite.db, cfg(), NOW, WINDOW);
      expect(m.sample).toBe(5);
      expect(m.unit).toBe("deploys_per_day");
      expect(m.gap).toBeNull();
      expect(m.value).toBeCloseTo(5 / 7, 5);
    });

    it("returns null with gap='no_repos' when repos is empty", () => {
      const m = deploymentFrequency(suite.db, cfg({ repos: [] }), NOW, WINDOW);
      expect(m.value).toBeNull();
      expect(m.sample).toBe(0);
      expect(m.gap).toBe("no_repos");
    });

    it("returns null with gap='no_deployment_data' when zero ci_run titles match the regex", () => {
      seedCiRun(suite.db, "gha-1", {
        service: "github_actions",
        title: "CI lint",
        conclusion: "success",
        repo: "nimbus-agent/payments",
        modifiedAt: NOW - 86_400_000,
      });
      const m = deploymentFrequency(suite.db, cfg(), NOW, WINDOW);
      expect(m.value).toBeNull();
      expect(m.sample).toBe(0);
      expect(m.gap).toBe("no_deployment_data");
    });

    it("emits gap='low_sample' when fewer than 3 deploys in window", () => {
      for (let i = 0; i < 2; i++) {
        seedCiRun(suite.db, `gha-${i}`, {
          service: "github_actions",
          title: "Deploy production",
          conclusion: "success",
          repo: "nimbus-agent/payments",
          modifiedAt: NOW - (i + 1) * 86_400_000,
        });
      }
      const m = deploymentFrequency(suite.db, cfg(), NOW, WINDOW);
      expect(m.sample).toBe(2);
      expect(m.gap).toBe("low_sample");
      expect(m.value).toBeCloseTo(2 / 7, 5);
    });
  });

  describe("leadTimeForChanges", () => {
    it("returns median seconds for PRs with merge_commit_sha matching a deploy headSha", () => {
      const t0 = NOW - 3 * 86_400_000;
      const leadTimes = [3600, 7200, 10800];
      for (let i = 0; i < 3; i++) {
        const mergedAt = t0 + i * 100_000;
        const lt = leadTimes[i];
        if (lt === undefined) throw new Error("unreachable");
        const deployedAt = mergedAt + lt * 1000;
        seedPr(suite.db, `pr-${i}`, {
          service: "github",
          repo: "nimbus-agent/payments",
          merged: true,
          mergedAt,
          mergeCommitSha: `sha-${i}`,
          labels: [],
          modifiedAt: mergedAt,
        });
        seedCiRun(suite.db, `gha-${i}`, {
          service: "github_actions",
          title: "Deploy production",
          conclusion: "success",
          repo: "nimbus-agent/payments",
          headSha: `sha-${i}`,
          modifiedAt: deployedAt,
        });
      }
      const m = leadTimeForChanges(suite.db, cfg(), NOW, WINDOW);
      expect(m.unit).toBe("seconds_median");
      expect(m.sample).toBe(3);
      expect(m.value).toBe(7200);
      expect(m.gap).toBeNull();
    });

    it("emits gap='approximate_lead_time' when at least one merged PR has no merge_commit_sha", () => {
      const t0 = NOW - 3 * 86_400_000;
      seedPr(suite.db, "pr-1", {
        service: "github",
        repo: "nimbus-agent/payments",
        merged: true,
        mergedAt: t0,
        mergeCommitSha: "sha-1",
        modifiedAt: t0,
      });
      seedCiRun(suite.db, "gha-1", {
        service: "github_actions",
        title: "Deploy production",
        conclusion: "success",
        repo: "nimbus-agent/payments",
        headSha: "sha-1",
        modifiedAt: t0 + 3600 * 1000,
      });
      seedPr(suite.db, "pr-2", {
        service: "github",
        repo: "nimbus-agent/payments",
        merged: true,
        mergedAt: t0 + 100_000,
        modifiedAt: t0 + 100_000,
      });
      seedCiRun(suite.db, "gha-2", {
        service: "github_actions",
        title: "Deploy production",
        conclusion: "success",
        repo: "nimbus-agent/payments",
        headSha: "sha-other",
        modifiedAt: t0 + 200_000,
      });
      seedCiRun(suite.db, "gha-3", {
        service: "github_actions",
        title: "Deploy production",
        conclusion: "success",
        repo: "nimbus-agent/payments",
        headSha: "sha-another",
        modifiedAt: t0 + 300_000,
      });
      const m = leadTimeForChanges(suite.db, cfg(), NOW, WINDOW);
      expect(m.gap).toBe("approximate_lead_time");
      expect(m.sample).toBe(1);
      expect(m.value).toBe(3600);
    });

    it("excludes PRs whose labels intersect cfg.excludePrLabels", () => {
      const t0 = NOW - 3 * 86_400_000;
      seedPr(suite.db, "pr-revert", {
        service: "github",
        repo: "nimbus-agent/payments",
        merged: true,
        mergedAt: t0,
        mergeCommitSha: "sha-revert",
        labels: ["revert"],
        modifiedAt: t0,
      });
      for (let i = 0; i < 3; i++) {
        const mergedAt = t0 + (i + 1) * 100_000;
        seedPr(suite.db, `pr-${i}`, {
          service: "github",
          repo: "nimbus-agent/payments",
          merged: true,
          mergedAt,
          mergeCommitSha: `sha-${i}`,
          modifiedAt: mergedAt,
        });
        seedCiRun(suite.db, `gha-${i}`, {
          service: "github_actions",
          title: "Deploy production",
          conclusion: "success",
          repo: "nimbus-agent/payments",
          headSha: `sha-${i}`,
          modifiedAt: mergedAt + 60_000,
        });
      }
      seedCiRun(suite.db, "gha-revert", {
        service: "github_actions",
        title: "Deploy production",
        conclusion: "success",
        repo: "nimbus-agent/payments",
        headSha: "sha-revert",
        modifiedAt: t0 + 60_000,
      });
      const m = leadTimeForChanges(suite.db, cfg(), NOW, WINDOW);
      expect(m.sample).toBe(3);
      expect(m.value).toBe(60);
      expect(m.gap).toBeNull();
    });

    it("returns gap='no_repos' when repos is empty", () => {
      const m = leadTimeForChanges(suite.db, cfg({ repos: [] }), NOW, WINDOW);
      expect(m.value).toBeNull();
      expect(m.gap).toBe("no_repos");
    });

    it("returns gap='no_deployment_data' when there are no matching deploys", () => {
      const m = leadTimeForChanges(suite.db, cfg(), NOW, WINDOW);
      expect(m.value).toBeNull();
      expect(m.gap).toBe("no_deployment_data");
    });
  });
});
