import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURRENT_SCHEMA_VERSION } from "../../../src/index/local-index.ts";
import { computeDeployPreflight } from "../../../src/preflight/preflight.ts";
import { openSeededDbFile } from "../../helpers/migrated-db-seed.ts";
import { cfg } from "./preflight.test-helpers.ts";

function seedIncident(
  db: Database,
  id: string,
  opts: {
    status: "triggered" | "acknowledged" | "resolved";
    severity?: string;
    urgency?: string;
    pagerdutyServiceId: string;
    openedAtMs: number;
    title?: string;
    url?: string;
  },
) {
  const meta: Record<string, unknown> = {
    status: opts.status,
    pagerduty_service_id: opts.pagerdutyServiceId,
    opened_at_ms: opts.openedAtMs,
  };
  if (opts.severity !== undefined) meta.severity = opts.severity;
  if (opts.urgency !== undefined) meta.urgency = opts.urgency;
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url,
                       modified_at, author_id, metadata, synced_at, pinned)
     VALUES (?, 'pagerduty', 'incident', ?, ?, '', ?, NULL, ?, NULL, ?, ?, 0)`,
    [
      id,
      id,
      opts.title ?? "Incident",
      opts.url ?? null,
      opts.openedAtMs,
      JSON.stringify(meta),
      opts.openedAtMs,
    ],
  );
}

describe("computeDeployPreflight: verdict + envelope", () => {
  let dir: string;
  let db: Database;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-preflight-"));
    db = openSeededDbFile(join(dir, "nimbus.db"), CURRENT_SCHEMA_VERSION);
  });
  afterEach(() => {
    db.close();
    try {
      // maxRetries: 0 / retryDelay: 0 — a pinned handle must fail FAST rather than block
      // the hook's timeout budget; a leaked temp dir is the accepted trade-off (#972,
      // #973). Do NOT turn this back into a blocking retry.
      rmSync(dir, { recursive: true, force: true, maxRetries: 0, retryDelay: 0 });
    } catch {
      /* non-fatal */
    }
  });

  it("returns verdict='ok' when every check has count===0 even with gaps present", () => {
    const now = 1_715_000_000_000;
    const out = computeDeployPreflight(db, cfg({ pagerdutyServices: [] }), "main", now, 10);
    expect(out.verdict).toBe("ok");
    expect(out.checks.active_p1_incidents.count).toBe(0);
    expect(out.checks.active_p1_incidents.gap).toBe("no_pagerduty_mapping");
    expect(out.service).toBe("payment-service");
    expect(out.target_ref).toBe("main");
    expect(out.computed_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("returns verdict='warn' when any check has count>0", () => {
    const now = 1_715_000_000_000;
    seedIncident(db, "pagerduty:inc_1", {
      status: "triggered",
      severity: "P1",
      pagerdutyServiceId: "P12ABCD",
      openedAtMs: now - 60_000,
    });
    const out = computeDeployPreflight(db, cfg(), "main", now, 10);
    expect(out.verdict).toBe("warn");
    expect(out.checks.active_p1_incidents.count).toBe(1);
  });
});

describe("computeDeployPreflight: active_p1_incidents check", () => {
  let dir: string;
  let db: Database;
  const now = 1_715_000_000_000;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-preflight-inc-"));
    db = openSeededDbFile(join(dir, "nimbus.db"), CURRENT_SCHEMA_VERSION);
  });
  afterEach(() => {
    db.close();
    try {
      // maxRetries: 0 / retryDelay: 0 — a pinned handle must fail FAST rather than block
      // the hook's timeout budget; a leaked temp dir is the accepted trade-off (#972,
      // #973). Do NOT turn this back into a blocking retry.
      rmSync(dir, { recursive: true, force: true, maxRetries: 0, retryDelay: 0 });
    } catch {
      /* non-fatal */
    }
  });

  it("counts triggered + acknowledged P1 incidents on the configured PD service", () => {
    seedIncident(db, "pagerduty:inc_1", {
      status: "triggered",
      severity: "P1",
      pagerdutyServiceId: "P12ABCD",
      openedAtMs: now - 60_000,
    });
    seedIncident(db, "pagerduty:inc_2", {
      status: "acknowledged",
      severity: "P1",
      pagerdutyServiceId: "P12ABCD",
      openedAtMs: now - 120_000,
    });
    seedIncident(db, "pagerduty:inc_3", {
      status: "resolved",
      severity: "P1",
      pagerdutyServiceId: "P12ABCD",
      openedAtMs: now - 180_000,
    });
    seedIncident(db, "pagerduty:inc_4", {
      status: "triggered",
      severity: "P2",
      pagerdutyServiceId: "P12ABCD",
      openedAtMs: now - 240_000,
    });
    const out = computeDeployPreflight(db, cfg(), "main", now, 10);
    expect(out.checks.active_p1_incidents.count).toBe(2);
    expect(out.checks.active_p1_incidents.gap).toBeNull();
  });

  it("excludes incidents on other PagerDuty services", () => {
    seedIncident(db, "pagerduty:other_svc", {
      status: "triggered",
      severity: "P1",
      pagerdutyServiceId: "P-OTHER",
      openedAtMs: now - 60_000,
    });
    const out = computeDeployPreflight(db, cfg(), "main", now, 10);
    expect(out.checks.active_p1_incidents.count).toBe(0);
  });

  it("emits gap='no_pagerduty_mapping' when cfg.pagerdutyServices is empty", () => {
    const out = computeDeployPreflight(db, cfg({ pagerdutyServices: [] }), "main", now, 10);
    expect(out.checks.active_p1_incidents.count).toBe(0);
    expect(out.checks.active_p1_incidents.gap).toBe("no_pagerduty_mapping");
  });

  it("caps findings to max_findings (most recent first)", () => {
    for (let i = 0; i < 15; i++) {
      seedIncident(db, `pagerduty:inc_${i}`, {
        status: "triggered",
        severity: "P1",
        pagerdutyServiceId: "P12ABCD",
        openedAtMs: now - i * 60_000,
      });
    }
    const out = computeDeployPreflight(db, cfg(), "main", now, 5);
    expect(out.checks.active_p1_incidents.count).toBe(15);
    expect(out.checks.active_p1_incidents.findings).toHaveLength(5);
    expect(out.checks.active_p1_incidents.findings[0]?.id).toBe("pagerduty:inc_0");
  });

  it('alias "critical" counts toward P1 and preserves raw severity in finding', () => {
    seedIncident(db, "pagerduty:inc_crit", {
      status: "triggered",
      severity: "Critical",
      pagerdutyServiceId: "P12ABCD",
      openedAtMs: now - 60_000,
    });
    const out = computeDeployPreflight(
      db,
      cfg({ severityP1Aliases: ["critical"] }),
      "main",
      now,
      10,
    );
    expect(out.checks.active_p1_incidents.count).toBe(1);
    expect(out.checks.active_p1_incidents.findings[0]?.severity).toBe("Critical");
  });

  it("alias match is case-insensitive on both sides", () => {
    seedIncident(db, "pagerduty:inc_upper", {
      status: "triggered",
      severity: "CRITICAL",
      pagerdutyServiceId: "P12ABCD",
      openedAtMs: now - 60_000,
    });
    seedIncident(db, "pagerduty:inc_p1", {
      status: "triggered",
      severity: "P1",
      pagerdutyServiceId: "P12ABCD",
      openedAtMs: now - 120_000,
    });
    const out = computeDeployPreflight(
      db,
      cfg({ severityP1Aliases: ["critical"] }),
      "main",
      now,
      10,
    );
    expect(out.checks.active_p1_incidents.count).toBe(2);
  });

  it("empty severityP1Aliases preserves verbatim P1 behavior", () => {
    seedIncident(db, "pagerduty:inc_p1", {
      status: "triggered",
      severity: "P1",
      pagerdutyServiceId: "P12ABCD",
      openedAtMs: now - 60_000,
    });
    seedIncident(db, "pagerduty:inc_crit", {
      status: "triggered",
      severity: "Critical",
      pagerdutyServiceId: "P12ABCD",
      openedAtMs: now - 120_000,
    });
    const out = computeDeployPreflight(db, cfg(), "main", now, 10);
    expect(out.checks.active_p1_incidents.count).toBe(1);
    expect(out.checks.active_p1_incidents.findings[0]?.id).toBe("pagerduty:inc_p1");
  });

  it('emits gap="pagerduty_urgency_without_priority" when count===0 and high-urgency incidents lack priority', () => {
    seedIncident(db, "pagerduty:no_pri", {
      status: "triggered",
      urgency: "high",
      pagerdutyServiceId: "P12ABCD",
      openedAtMs: now - 60_000,
    });
    const out = computeDeployPreflight(db, cfg(), "main", now, 10);
    expect(out.checks.active_p1_incidents.count).toBe(0);
    expect(out.checks.active_p1_incidents.gap).toBe("pagerduty_urgency_without_priority");
  });

  it("urgency-gap is suppressed when count > 0", () => {
    seedIncident(db, "pagerduty:has_p1", {
      status: "triggered",
      severity: "P1",
      pagerdutyServiceId: "P12ABCD",
      openedAtMs: now - 60_000,
    });
    seedIncident(db, "pagerduty:no_pri", {
      status: "triggered",
      urgency: "high",
      pagerdutyServiceId: "P12ABCD",
      openedAtMs: now - 30_000,
    });
    const out = computeDeployPreflight(db, cfg(), "main", now, 10);
    expect(out.checks.active_p1_incidents.count).toBe(1);
    expect(out.checks.active_p1_incidents.gap).toBeNull();
  });

  it("urgency-gap defers to no_pagerduty_mapping when no services configured", () => {
    seedIncident(db, "pagerduty:no_pri", {
      status: "triggered",
      urgency: "high",
      pagerdutyServiceId: "P12ABCD",
      openedAtMs: now - 60_000,
    });
    const out = computeDeployPreflight(db, cfg({ pagerdutyServices: [] }), "main", now, 10);
    expect(out.checks.active_p1_incidents.count).toBe(0);
    expect(out.checks.active_p1_incidents.gap).toBe("no_pagerduty_mapping");
  });

  it("urgency-gap requires status in (triggered, acknowledged) — resolved high-urgency does not trigger", () => {
    seedIncident(db, "pagerduty:resolved_high", {
      status: "resolved",
      urgency: "high",
      pagerdutyServiceId: "P12ABCD",
      openedAtMs: now - 60_000,
    });
    const out = computeDeployPreflight(db, cfg(), "main", now, 10);
    expect(out.checks.active_p1_incidents.count).toBe(0);
    expect(out.checks.active_p1_incidents.gap).toBeNull();
  });
});
