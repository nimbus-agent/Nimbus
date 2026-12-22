import { describe, expect, test } from "bun:test";
import {
  DEFAULT_PREFLIGHT_RISK_CONFIG,
  type NimbusPreflightRiskToml,
  parseNimbusTomlPreflightRisk,
} from "../config/preflight-risk-toml.ts";
import { EMPTY_NIMBUS_VAULT, syncTestContext } from "../connectors/connector-sync-test-helpers.ts";
import { githubActionsRunMetadata } from "../connectors/github-actions-sync.ts";
import {
  changeVelocityFactor,
  oncallCoverageFactor,
  RISK_BASELINE_MIN_SAMPLE,
  timeOfWeekFactor,
} from "./deploy-risk.ts";
import {
  cfgOf,
  DAY,
  HOUR,
  NOW,
  setupDeployRiskTests,
  shift,
  UTC_CONFIG,
} from "./testing/deploy-risk.test-helpers.ts";

const own = setupDeployRiskTests();
const { inputs, deploy, seedBaseline, seedShifts } = own;

// ---------------------------------------------------------------------------
describe("time_of_week", () => {
  test("a Wednesday morning is normal and known", () => {
    const f = timeOfWeekFactor(inputs());
    expect(f).toMatchObject({ id: "time_of_week", level: "low", known: true });
    expect(f.evidence).toContain("wed 10:00 in UTC");
  });

  test("Friday after 15:00 is inside the default quiet window; 14:59 is not; 23:59 still is", () => {
    const at = (h: number, m: number) =>
      timeOfWeekFactor(inputs({ nowMs: Date.UTC(2026, 10, 20, h, m) }));
    expect(at(14, 59).level).toBe("low");
    expect(at(15, 0)).toMatchObject({ level: "elevated", known: true });
    expect(at(15, 0).evidence).toContain("fri 15:00-24:00");
    expect(at(23, 59).level).toBe("elevated");
  });

  test("weekends are quiet days; Monday is not", () => {
    expect(timeOfWeekFactor(inputs({ nowMs: Date.UTC(2026, 10, 21, 12) })).level).toBe("elevated");
    expect(timeOfWeekFactor(inputs({ nowMs: Date.UTC(2026, 10, 22, 12) })).evidence).toContain(
      "quiet day (sun)",
    );
    expect(timeOfWeekFactor(inputs({ nowMs: Date.UTC(2026, 10, 16, 12) })).level).toBe("low");
  });

  test("the quiet window is read in the configured zone across a DST change", () => {
    const berlin: NimbusPreflightRiskToml = {
      ...DEFAULT_PREFLIGHT_RISK_CONFIG,
      tz: "Europe/Berlin",
    };
    // Europe/Berlin moves from UTC+1 to UTC+2 on Sunday 2026-03-29. 13:30Z on a Friday is 14:30 local
    // before the change and 15:30 local after it, so the same UTC time flips across the boundary.
    const beforeDst = timeOfWeekFactor(
      inputs({ risk: berlin, nowMs: Date.UTC(2026, 2, 27, 13, 30) }),
    );
    const afterDst = timeOfWeekFactor(
      inputs({ risk: berlin, nowMs: Date.UTC(2026, 3, 3, 13, 30) }),
    );
    expect(beforeDst.level).toBe("low");
    expect(beforeDst.evidence).toContain("fri 14:30 in Europe/Berlin");
    expect(afterDst.level).toBe("elevated");
    expect(afterDst.evidence).toContain("fri 15:30 in Europe/Berlin");
    // And 14:30Z is 15:30 local BEFORE the change: quiet.
    expect(
      timeOfWeekFactor(inputs({ risk: berlin, nowMs: Date.UTC(2026, 2, 27, 14, 30) })).level,
    ).toBe("elevated");
  });

  test("a zone the runtime cannot resolve is unknown, not low", () => {
    const f = timeOfWeekFactor(inputs({ risk: { ...UTC_CONFIG, tz: "Not/AZone" } }));
    expect(f).toMatchObject({ level: "unknown", known: false });
  });

  test("empty quiet lists mean nothing is quiet", () => {
    const none = parseNimbusTomlPreflightRisk(
      '[preflight.risk]\nquiet_days = []\nquiet_hours = []\ntz = "UTC"\n',
    );
    expect(timeOfWeekFactor(inputs({ risk: none, nowMs: Date.UTC(2026, 10, 21, 12) })).level).toBe(
      "low",
    );
  });
});

// ---------------------------------------------------------------------------
describe("change_velocity", () => {
  test("a service with no deployment history is unknown", () => {
    const f = changeVelocityFactor(inputs());
    expect(f).toMatchObject({ id: "change_velocity", level: "unknown", known: false });
    expect(f.evidence).toContain("no deployment history");
  });

  test("a service with no repos bound is unknown", () => {
    const f = changeVelocityFactor(inputs({ cfg: cfgOf({ repos: [] }) }));
    expect(f.level).toBe("unknown");
    expect(f.evidence).toContain("no_repos");
  });

  test("too little history for a baseline is unknown, and says how little", () => {
    for (let i = 0; i < RISK_BASELINE_MIN_SAMPLE - 1; i += 1) {
      deploy("success", NOW - (10 + i) * DAY);
    }
    deploy("success", NOW - HOUR);
    const f = changeVelocityFactor(inputs());
    expect(f.level).toBe("unknown");
    expect(f.evidence).toContain("not enough history");
  });

  test("a steady cadence is low", () => {
    seedBaseline();
    deploy("success", NOW - 3 * HOUR);
    const f = changeVelocityFactor(inputs());
    expect(f).toMatchObject({ level: "low", known: true });
    expect(f.evidence).toContain("1 in 24h");
  });

  test("two deploys in a day against a one-a-day baseline is elevated", () => {
    seedBaseline();
    deploy("success", NOW - 2 * HOUR);
    deploy("success", NOW - 3 * HOUR);
    expect(changeVelocityFactor(inputs())).toMatchObject({ level: "elevated", known: true });
  });

  test("four deploys in a day against a one-a-day baseline is high", () => {
    seedBaseline();
    for (let i = 1; i <= 4; i += 1) deploy("success", NOW - i * HOUR);
    expect(changeVelocityFactor(inputs())).toMatchObject({ level: "high", known: true });
  });

  test("a busy week against a quiet baseline is elevated even with nothing in the last day", () => {
    for (const d of [10, 15, 20]) deploy("success", NOW - d * DAY);
    for (let i = 0; i < 8; i += 1) deploy("success", NOW - (2 + (i % 5)) * DAY - i * 1000);
    const f = changeVelocityFactor(inputs());
    expect(f).toMatchObject({ level: "elevated", known: true });
    expect(f.evidence).toContain("0 in 24h and 8 in 7d");
  });

  test("failed deployments are not counted as change velocity", () => {
    seedBaseline();
    for (let i = 1; i <= 4; i += 1) deploy("failure", NOW - i * HOUR);
    expect(changeVelocityFactor(inputs()).level).toBe("low");
  });

  test("a normal count with a CI provider the index cannot judge is unknown, not low", () => {
    const cfg = cfgOf({
      repos: [
        { provider: "github", providerId: "org/repo" },
        { provider: "bitbucket", providerId: "org/bb" },
      ],
    });
    const ctx = syncTestContext(own.db, EMPTY_NIMBUS_VAULT, "github_actions");
    for (const d of [10, 15, 20]) {
      const at = NOW - d * DAY;
      ctx.upsertItem({
        service: "github_actions",
        type: "ci_run",
        externalId: `org/repo#run-${String(d)}`,
        title: "Deploy prod",
        bodyPreview: "",
        url: null,
        canonicalUrl: null,
        modifiedAt: at,
        authorId: null,
        metadata: githubActionsRunMetadata(
          "org/repo",
          {
            id: d,
            name: "Deploy prod",
            status: "completed",
            conclusion: "success",
            head_branch: "main",
            created_at: new Date(at).toISOString(),
          },
          NOW,
        ),
        pinned: false,
        syncedAt: NOW,
      });
    }
    const f = changeVelocityFactor(inputs({ cfg }));
    expect(f).toMatchObject({ level: "unknown", known: false });
    expect(f.evidence).toContain("cannot be judged");
  });
});

// ---------------------------------------------------------------------------
describe("oncall_coverage", () => {
  test("no PagerDuty binding is unknown", () => {
    const f = oncallCoverageFactor(inputs({ cfg: cfgOf({ pagerdutyServices: [] }) }));
    expect(f).toMatchObject({ id: "oncall_coverage", level: "unknown", known: false });
  });

  test("no shift data at all is unknown, never uncovered", () => {
    const f = oncallCoverageFactor(inputs());
    expect(f.level).toBe("unknown");
    expect(f.evidence).toContain("not the same as uncovered");
  });

  test("someone on call now is low", () => {
    seedShifts([shift()]);
    expect(oncallCoverageFactor(inputs())).toMatchObject({ level: "low", known: true });
  });

  test("fresh shift data showing nobody now is elevated and names the service", () => {
    seedShifts([shift({ startMs: NOW - 5 * HOUR, endMs: NOW - HOUR })]);
    const f = oncallCoverageFactor(inputs());
    expect(f).toMatchObject({ level: "elevated", known: true });
    expect(f.evidence).toContain("nobody on call");
    expect(f.evidence).toContain("PD1");
  });

  test("stale shift data is unknown in both directions", () => {
    seedShifts([shift({ startMs: NOW - 5 * HOUR, endMs: NOW - HOUR })], NOW - 3 * HOUR);
    expect(oncallCoverageFactor(inputs()).level).toBe("unknown");
    own.db.run("DELETE FROM item WHERE type = 'oncall_shift'");
    seedShifts([shift()], NOW - 3 * HOUR);
    expect(oncallCoverageFactor(inputs()).level).toBe("unknown");
  });

  test("an incomplete service map is unknown", () => {
    seedShifts([shift({ startMs: NOW - 5 * HOUR, endMs: NOW - HOUR, serviceMapComplete: false })]);
    expect(oncallCoverageFactor(inputs()).level).toBe("unknown");
  });

  test("shifts for other services only are unknown (no match is not uncovered)", () => {
    seedShifts([shift({ serviceIds: ["PD9"] })]);
    expect(oncallCoverageFactor(inputs()).level).toBe("unknown");
  });

  test("one covered PagerDuty service among two uncovered ones is low", () => {
    seedShifts([
      shift({ serviceIds: ["PD2"] }),
      shift({ userId: "U2", serviceIds: ["PD1"], startMs: NOW - 5 * HOUR, endMs: NOW - HOUR }),
    ]);
    expect(
      oncallCoverageFactor(inputs({ cfg: cfgOf({ pagerdutyServices: ["PD1", "PD2"] }) })).level,
    ).toBe("low");
  });
});
