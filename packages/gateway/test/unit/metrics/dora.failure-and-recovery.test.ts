import { describe, expect, it } from "bun:test";
import {
  changeFailureRate,
  computeDoraMetrics,
  deploymentFrequency,
  mttr,
} from "../../../src/metrics/dora.ts";
import {
  cfg,
  NOW,
  seedCiRun,
  seedIncident,
  setupDoraMetrics,
  WINDOW,
} from "./dora.test-helpers.ts";

describe("DORA metrics calculators", () => {
  const suite = setupDoraMetrics();

  describe("changeFailureRate", () => {
    it("attributes incident to most-recent-preceding deploy within window", () => {
      const t0 = NOW - 3 * 86_400_000;
      seedCiRun(suite.db, "d1", {
        service: "github_actions",
        title: "Deploy",
        conclusion: "success",
        repo: "nimbus-agent/payments",
        headSha: "sha-1",
        modifiedAt: t0,
      });
      seedCiRun(suite.db, "d2", {
        service: "github_actions",
        title: "Deploy",
        conclusion: "success",
        repo: "nimbus-agent/payments",
        headSha: "sha-2",
        modifiedAt: t0 + 10 * 60_000, // 10 min later
      });
      seedCiRun(suite.db, "d3", {
        service: "github_actions",
        title: "Deploy",
        conclusion: "success",
        repo: "nimbus-agent/payments",
        headSha: "sha-3",
        modifiedAt: t0 + 2 * 86_400_000, // 2 days after d2
      });
      seedIncident(suite.db, "inc-1", {
        status: "resolved",
        pagerdutyServiceId: "P1",
        openedAt: t0 + 10 * 60_000 + 30 * 60_000,
        resolvedAt: t0 + 10 * 60_000 + 60 * 60_000,
      });
      const m = changeFailureRate(suite.db, cfg(), NOW, WINDOW);
      expect(m.value).toBeCloseTo(1 / 3, 5);
      expect(m.sample).toBe(3);
      expect(m.gap).toBeNull();
    });

    it("two close-together deploys followed by one incident — only the second is counted as failed", () => {
      const t0 = NOW - 3 * 86_400_000;
      seedCiRun(suite.db, "d1", {
        service: "github_actions",
        title: "Deploy",
        conclusion: "success",
        repo: "nimbus-agent/payments",
        headSha: "sha-1",
        modifiedAt: t0,
      });
      seedCiRun(suite.db, "d2", {
        service: "github_actions",
        title: "Deploy",
        conclusion: "success",
        repo: "nimbus-agent/payments",
        headSha: "sha-2",
        modifiedAt: t0 + 60_000, // 1 minute later
      });
      seedCiRun(suite.db, "d3", {
        service: "github_actions",
        title: "Deploy",
        conclusion: "success",
        repo: "nimbus-agent/payments",
        headSha: "sha-3",
        modifiedAt: t0 + 86_400_000, // 1 day after d2
      });
      seedIncident(suite.db, "inc-1", {
        status: "resolved",
        pagerdutyServiceId: "P1",
        openedAt: t0 + 60_000 + 10 * 60_000,
        resolvedAt: t0 + 60_000 + 20 * 60_000,
      });
      const m = changeFailureRate(suite.db, cfg(), NOW, WINDOW);
      expect(m.value).toBeCloseTo(1 / 3, 5);
      expect(m.sample).toBe(3);
    });

    it("emits gap='no_pagerduty_mapping' when pagerdutyServices is empty", () => {
      for (let i = 0; i < 3; i++) {
        seedCiRun(suite.db, `d${i}`, {
          service: "github_actions",
          title: "Deploy",
          conclusion: "success",
          repo: "nimbus-agent/payments",
          headSha: `sha-${i}`,
          modifiedAt: NOW - (i + 1) * 86_400_000,
        });
      }
      const m = changeFailureRate(suite.db, cfg({ pagerdutyServices: [] }), NOW, WINDOW);
      expect(m.value).toBeNull();
      expect(m.gap).toBe("no_pagerduty_mapping");
      expect(m.sample).toBe(3);
    });

    it("computes ratio correctly when some deploys have no associated incidents", () => {
      const t0 = NOW - 3 * 86_400_000;
      for (let i = 0; i < 4; i++) {
        seedCiRun(suite.db, `d${i}`, {
          service: "github_actions",
          title: "Deploy",
          conclusion: "success",
          repo: "nimbus-agent/payments",
          headSha: `sha-${i}`,
          modifiedAt: t0 + i * 86_400_000,
        });
      }
      seedIncident(suite.db, "inc-1", {
        status: "resolved",
        pagerdutyServiceId: "P1",
        openedAt: t0 + 10 * 60_000,
        resolvedAt: t0 + 20 * 60_000,
      });
      const m = changeFailureRate(suite.db, cfg(), NOW, WINDOW);
      expect(m.value).toBeCloseTo(1 / 4, 5);
      expect(m.sample).toBe(4);
      expect(m.gap).toBeNull();
    });
  });

  describe("mttr", () => {
    it("returns median resolution time in seconds", () => {
      const t0 = NOW - 3 * 86_400_000;
      seedIncident(suite.db, "inc-1", {
        status: "resolved",
        pagerdutyServiceId: "P1",
        openedAt: t0,
        resolvedAt: t0 + 60_000,
      });
      seedIncident(suite.db, "inc-2", {
        status: "resolved",
        pagerdutyServiceId: "P1",
        openedAt: t0 + 1000,
        resolvedAt: t0 + 1000 + 120_000,
      });
      seedIncident(suite.db, "inc-3", {
        status: "resolved",
        pagerdutyServiceId: "P1",
        openedAt: t0 + 2000,
        resolvedAt: t0 + 2000 + 180_000,
      });
      const m = mttr(suite.db, cfg(), NOW, WINDOW);
      expect(m.value).toBe(120);
      expect(m.unit).toBe("seconds_median");
      expect(m.sample).toBe(3);
      expect(m.gap).toBeNull();
    });

    it("N=1 → low_sample gap", () => {
      const t0 = NOW - 86_400_000;
      seedIncident(suite.db, "inc-1", {
        status: "resolved",
        pagerdutyServiceId: "P1",
        openedAt: t0,
        resolvedAt: t0 + 60_000,
      });
      const m = mttr(suite.db, cfg(), NOW, WINDOW);
      expect(m.value).toBe(60);
      expect(m.sample).toBe(1);
      expect(m.gap).toBe("low_sample");
    });

    it("N=2 → low_sample gap", () => {
      const t0 = NOW - 86_400_000;
      seedIncident(suite.db, "inc-1", {
        status: "resolved",
        pagerdutyServiceId: "P1",
        openedAt: t0,
        resolvedAt: t0 + 60_000,
      });
      seedIncident(suite.db, "inc-2", {
        status: "resolved",
        pagerdutyServiceId: "P1",
        openedAt: t0 + 1000,
        resolvedAt: t0 + 1000 + 180_000,
      });
      const m = mttr(suite.db, cfg(), NOW, WINDOW);
      expect(m.value).toBe(Math.floor((60 + 180) / 2));
      expect(m.sample).toBe(2);
      expect(m.gap).toBe("low_sample");
    });

    it("emits gap='no_pagerduty_mapping' when pagerdutyServices is empty", () => {
      const m = mttr(suite.db, cfg({ pagerdutyServices: [] }), NOW, WINDOW);
      expect(m.value).toBeNull();
      expect(m.sample).toBe(0);
      expect(m.gap).toBe("no_pagerduty_mapping");
    });

    it("ignores incidents with no pagerduty_service_id field", () => {
      const t0 = NOW - 86_400_000;
      suite.db.run(
        `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url,
                           modified_at, author_id, metadata, synced_at, pinned)
         VALUES (?, 'pagerduty', 'incident', ?, 'Incident', '', NULL, NULL, ?, NULL, ?, ?, 0)`,
        [
          "pagerduty:inc_no_service",
          "inc_no_service",
          t0 + 60_000,
          JSON.stringify({ status: "resolved", opened_at_ms: t0, resolved_at_ms: t0 + 60_000 }),
          t0 + 60_000,
        ],
      );
      for (let i = 0; i < 3; i++) {
        seedIncident(suite.db, `pagerduty:inc_${i}`, {
          status: "resolved",
          pagerdutyServiceId: "P1",
          openedAt: t0 + i * 1000,
          resolvedAt: t0 + i * 1000 + (i + 1) * 60_000,
        });
      }
      const result = mttr(suite.db, cfg(), NOW, WINDOW);
      expect(result.sample).toBe(3);
      expect(result.gap).toBeNull();
    });
  });

  describe("computeDoraMetrics envelope", () => {
    it("returns all four metrics with computed_at ISO string set to nowMs", () => {
      const result = computeDoraMetrics(suite.db, cfg(), NOW, WINDOW);
      expect(result.service).toBe("payment-service");
      expect(result.since_ms).toBe(WINDOW);
      expect(result.computed_at).toBe(new Date(NOW).toISOString());
      expect(result.metrics.deployment_frequency).toBeDefined();
      expect(result.metrics.lead_time_for_changes).toBeDefined();
      expect(result.metrics.change_failure_rate).toBeDefined();
      expect(result.metrics.mttr).toBeDefined();
    });
  });

  describe("Multi-provider", () => {
    it("counts deploys across github_actions + gitlab when both providers are in cfg.repos", () => {
      const t0 = NOW - 86_400_000;
      seedCiRun(suite.db, "gha-1", {
        service: "github_actions",
        title: "Deploy",
        conclusion: "success",
        repo: "org/svc",
        headSha: "sha-gha",
        modifiedAt: t0,
      });
      seedCiRun(suite.db, "gl-1", {
        service: "gitlab",
        title: "Deploy",
        conclusion: "success",
        project: "org/svc-gl",
        headSha: "sha-gl",
        modifiedAt: t0 + 1000,
      });
      seedCiRun(suite.db, "gl-2", {
        service: "gitlab",
        title: "Deploy",
        conclusion: "success",
        project: "other/repo",
        modifiedAt: t0 + 2000,
      });
      seedCiRun(suite.db, "gha-2", {
        service: "github_actions",
        title: "Deploy",
        conclusion: "success",
        repo: "org/svc",
        headSha: "sha-gha-2",
        modifiedAt: t0 + 3000,
      });
      const multi = cfg({
        repos: [
          { provider: "github", providerId: "org/svc" },
          { provider: "gitlab", providerId: "org/svc-gl" },
        ],
      });
      const m = deploymentFrequency(suite.db, multi, NOW, WINDOW);
      expect(m.sample).toBe(3);
      expect(m.gap).toBeNull();
    });
  });
});
