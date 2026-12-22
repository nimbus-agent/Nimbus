import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import type { NegotiateBrief } from "./_lib/negotiate-types.ts";
import { renderNegotiate } from "./_lib/render.ts";
import { runNegotiate } from "./negotiate.ts";
import {
  ctxFor,
  emptyNegotiateBriefForRender,
  freshDb,
  seedMe,
} from "./testing/negotiate.test-helpers.ts";

/**
 * Writes a pagerduty incident and lets the REAL populator build the edges —
 * `upsertIndexedItem` calls `syncGraphFromIndexedItem` synchronously. Seeding
 * graph rows by hand would test the lane against a graph shape the populator
 * never produces.
 */
function seedIncident(
  db: Database,
  id: string,
  actors: { assignees?: string[]; resolvedBy?: string | null; modifiedAt?: number },
): void {
  upsertIndexedItem(db, {
    service: "pagerduty",
    type: "incident",
    externalId: id,
    title: `Incident ${id}`,
    bodyPreview: "",
    modifiedAt: actors.modifiedAt ?? Date.now(),
    syncedAt: Date.now(),
    metadata: {
      service: "checkout",
      assignee_emails: actors.assignees ?? [],
      resolved_by_email: actors.resolvedBy ?? null,
    },
  });
}

test("counts incidents resolved and assigned to the subject", async () => {
  const db = freshDb();
  seedMe(db);
  seedIncident(db, "PD-1", { assignees: ["jane@example.com"], resolvedBy: "jane@example.com" });
  seedIncident(db, "PD-2", { assignees: ["jane@example.com"] });

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));
  expect(brief.incidents?.resolved).toBe(1);
  expect(brief.incidents?.assigned).toBe(2);
  db.close();
});

test("counts in-window incidents nobody could be attributed to", async () => {
  const db = freshDb();
  seedMe(db);
  seedIncident(db, "PD-1", { assignees: ["jane@example.com"] });
  seedIncident(db, "PD-2", {});

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));
  expect(brief.incidents?.unattributable).toBe(1);
  db.close();
});

test("excludes incidents outside the window", async () => {
  const db = freshDb();
  seedMe(db);
  seedIncident(db, "PD-OLD", {
    assignees: ["jane@example.com"],
    resolvedBy: "jane@example.com",
    modifiedAt: Date.now() - 200 * 86_400_000,
  });

  const brief = await runNegotiate(
    { sinceMs: 90 * 24 * 60 * 60 * 1000, mePersonIdOverride: "person:me" },
    ctxFor(db),
  );
  expect(brief.incidents?.resolved).toBe(0);
  db.close();
});

test("a re-synced incident counts once, not twice", async () => {
  const db = freshDb();
  seedMe(db);
  seedIncident(db, "PD-1", { assignees: ["jane@example.com"], resolvedBy: "jane@example.com" });
  seedIncident(db, "PD-1", { assignees: ["jane@example.com"], resolvedBy: "jane@example.com" });

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));
  expect(brief.incidents?.resolved).toBe(1);
  db.close();
});

test("renders incident counts and cites the incidents resolved", async () => {
  const db = freshDb();
  seedMe(db);
  seedIncident(db, "PD-1", { assignees: ["jane@example.com"], resolvedBy: "jane@example.com" });
  seedIncident(db, "PD-2", { assignees: ["jane@example.com"] });

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));
  const markdown = renderNegotiate(brief);
  expect(markdown).toContain("## Incidents");
  expect(markdown).toContain("1 resolved, 2 assigned");
  expect(markdown).toContain("Incident PD-1");
  db.close();
});

// Zero unattributable must print nothing rather than "0 attributed to nobody",
// which reads as a warning about a problem that does not exist.
test("omits the unattributable line when it is zero", async () => {
  const db = freshDb();
  seedMe(db);
  seedIncident(db, "PD-1", { assignees: ["jane@example.com"] });

  const markdown = renderNegotiate(
    await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db)),
  );
  expect(markdown).not.toContain("attributed to nobody");
  db.close();
});

// A null lane means "could not be computed" and must never render as 0 — the
// same rule every other negotiate lane follows. Driven from a brief literal
// because no real run produces a null lane without forcing a failure.
test("a null incidents lane renders as could-not-be-computed, never as zero", () => {
  const db = freshDb();
  seedMe(db);
  const base = {
    ...emptyNegotiateBriefForRender(db),
    incidents: null,
  } satisfies NegotiateBrief;
  const markdown = renderNegotiate(base);
  expect(markdown).toContain("## Incidents");
  expect(markdown).toContain("_could not be computed_");
  expect(markdown).not.toContain("0 resolved");
  db.close();
});

// UNATTRIBUTABLE DISCRIMINATOR. `unattributable` is documented as counting in-window incidents
// with NO person edge AT ALL — not incidents merely lacking an edge to the SUBJECT. Every other
// fixture in this file seeds either an incident tied to the subject or one with no
// assignee/resolver at all, so both readings ("no edge to anyone" vs. "no edge to the subject")
// happen to agree. Here the incident carries a real person edge — just to a DIFFERENT person —
// so a wrong implementation that filtered `unattributable` on "no edge to the subject" would
// report 1, while the correct "no person edge at all" reading reports 0.
test("an incident assigned to someone other than the subject is not unattributable", async () => {
  const db = freshDb();
  seedMe(db);
  db.run("INSERT INTO person (id, display_name, canonical_email) VALUES (?, ?, ?)", [
    "person:other",
    "Other Person",
    "other@example.com",
  ]);
  seedIncident(db, "PD-1", { assignees: ["other@example.com"] });

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));
  expect(brief.incidents?.assigned).toBe(0);
  expect(brief.incidents?.resolved).toBe(0);
  expect(brief.incidents?.unattributable).toBe(0);
  db.close();
});

// THE FOUR-ZERO HONESTY CONTRACT (spec § 5.8). An index with no PagerDuty data must never
// render the same bare "0 resolved, 0 assigned" as a real measurement — each of the four
// distinct causes gets its own disclosure, or (for the fourth) none at all because it is a
// genuine count.

test("no PagerDuty connector at all raises a missing_connector gap naming pagerduty", async () => {
  const db = freshDb();
  seedMe(db);

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  const gap = brief.gaps.find(
    (g) => g.category === "missing_connector" && g.detail.includes("pagerduty"),
  );
  expect(gap).toBeDefined();
  expect(brief.gaps.some((g) => g.category === "missing_relation_emit")).toBe(false);
  db.close();
});

test("connector present but no incident edges raises missing_relation_emit, not missing_connector", async () => {
  const db = freshDb();
  seedMe(db);
  db.run("INSERT INTO sync_state (connector_id) VALUES ('pagerduty')");

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(
    brief.gaps.some((g) => g.category === "missing_connector" && g.detail.includes("pagerduty")),
  ).toBe(false);
  const gap = brief.gaps.find((g) => g.category === "missing_relation_emit");
  expect(gap).toBeDefined();
  // Pinned against the honest, scoped detail `detectMissingIncidentPersonEdges` builds —
  // the shared default ("not yet emitted by the graph populator") is false since
  // `syncIncidentPersonEdges` shipped, and this must not silently revert to it.
  expect(gap?.detail).toBe(
    "No PagerDuty incident in the index is attributed to a person — either none carry " +
      "an assignee or resolver, or their actor payloads carry no usable email.",
  );
  db.close();
});

test("incidents measured but attributed to nobody is a real count, not a gap", async () => {
  const db = freshDb();
  seedMe(db);
  db.run("INSERT INTO sync_state (connector_id) VALUES ('pagerduty')");
  // A `resolves` edge must exist elsewhere in the index so `detectMissingRelationToEntityType`
  // self-suppresses — this test is specifically about the `unattributable` MEASUREMENT, not
  // about the "no edges emitted yet" gap covered by the previous test.
  seedIncident(db, "PD-1", { assignees: ["jane@example.com"], resolvedBy: "jane@example.com" });
  seedIncident(db, "PD-2", {});
  // Also suppress the Sentry gap block (a sibling, structurally independent lane) so the
  // unscoped assertions below genuinely mean "no gap from any source", not "no pagerduty gap".
  db.run("INSERT INTO sync_state (connector_id) VALUES (?)", ["sentry"]);
  seedErrorIssue(db, "S-1", "jane@example.com");

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.incidents?.unattributable).toBeGreaterThan(0);
  expect(brief.gaps.some((g) => g.category === "missing_connector")).toBe(false);
  expect(brief.gaps.some((g) => g.category === "missing_relation_emit")).toBe(false);
  db.close();
});

test("healthy incident attribution raises neither gap note", async () => {
  const db = freshDb();
  seedMe(db);
  db.run("INSERT INTO sync_state (connector_id) VALUES ('pagerduty')");
  seedIncident(db, "PD-1", { assignees: ["jane@example.com"], resolvedBy: "jane@example.com" });
  // Also suppress the Sentry gap block (a sibling, structurally independent lane) so the
  // unscoped assertions below genuinely mean "no gap from any source", not "no pagerduty gap".
  db.run("INSERT INTO sync_state (connector_id) VALUES (?)", ["sentry"]);
  seedErrorIssue(db, "S-1", "jane@example.com");

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.gaps.some((g) => g.category === "missing_connector")).toBe(false);
  expect(brief.gaps.some((g) => g.category === "missing_relation_emit")).toBe(false);
  db.close();
});

function seedErrorIssue(db: Database, id: string, email: string | null): void {
  upsertIndexedItem(db, {
    service: "sentry",
    type: "error_issue",
    externalId: id,
    title: `TypeError in ${id}`,
    bodyPreview: "",
    modifiedAt: Date.now(),
    syncedAt: Date.now(),
    metadata: {
      org: "acme",
      project: "checkout",
      assignedTo: email === null ? null : { type: "user", id: "1", email },
    },
  });
}

test("counts error issues assigned to the subject", async () => {
  const db = freshDb();
  seedMe(db);
  seedErrorIssue(db, "S-1", "jane@example.com");
  seedErrorIssue(db, "S-2", "jane@example.com");
  seedErrorIssue(db, "S-3", null);

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));
  expect(brief.incidents?.errorIssuesAssigned).toBe(2);
  db.close();
});

// Error issues must NOT leak into the incident counts. Spec § 5.7.
test("error issues do not inflate the incident counts", async () => {
  const db = freshDb();
  seedMe(db);
  seedErrorIssue(db, "S-1", "jane@example.com");

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));
  expect(brief.incidents?.errorIssuesAssigned).toBe(1);
  expect(brief.incidents?.assigned).toBe(0);
  expect(brief.incidents?.resolved).toBe(0);
  expect(brief.incidents?.unattributable).toBe(0);
  db.close();
});

test("no sentry connector yields a missing_connector gap naming sentry", async () => {
  const db = freshDb();
  seedMe(db);
  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));
  const details = brief.gaps.map((g) => g.detail).join(" ");
  expect(brief.gaps.map((g) => g.category)).toContain("missing_connector");
  expect(details).toContain("sentry");
  db.close();
});

test("sentry present but no assignment edges yields a missing_relation_emit gap", async () => {
  const db = freshDb();
  seedMe(db);
  db.run("INSERT INTO sync_state (connector_id) VALUES (?)", ["sentry"]);
  seedErrorIssue(db, "S-1", null);

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));
  const relationGaps = brief.gaps.filter((g) => g.category === "missing_relation_emit");
  expect(relationGaps.length).toBeGreaterThan(0);
  // The remediation must be actionable, not the shared default — the default says
  // the edges are "not yet emitted by the graph populator", which is false here.
  expect(relationGaps.some((g) => (g.remediation ?? "").includes("sentry"))).toBe(true);
  // Pinned against the honest, scoped detail `detectMissingErrorIssuePersonEdges` builds
  // — an unassigned Sentry issue is the NORM, so this must not silently revert to the
  // shared default detail (which would make `nimbus index regraph` read as the fix for
  // the common case, when it is a no-op there).
  expect(
    relationGaps.some(
      (g) =>
        g.detail ===
        "No Sentry issue in the index is assigned to a resolvable person — either none " +
          "are assigned, or the assignee actors carry no usable email.",
    ),
  ).toBe(true);
  db.close();
});

test("a healthy sentry index emits neither sentry gap", async () => {
  const db = freshDb();
  seedMe(db);
  db.run("INSERT INTO sync_state (connector_id) VALUES (?)", ["sentry"]);
  seedErrorIssue(db, "S-1", "jane@example.com");

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));
  const sentryGaps = brief.gaps.filter((g) =>
    (g.detail + (g.remediation ?? "")).includes("sentry"),
  );
  expect(sentryGaps).toHaveLength(0);
  db.close();
});

test("renders error-issue assignments on their own line", async () => {
  const db = freshDb();
  seedMe(db);
  db.run("INSERT INTO sync_state (connector_id) VALUES (?)", ["sentry"]);
  seedErrorIssue(db, "S-1", "jane@example.com");
  seedErrorIssue(db, "S-2", "jane@example.com");

  const markdown = renderNegotiate(
    await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db)),
  );
  expect(markdown).toContain("## Incidents");
  expect(markdown).toContain("2 Sentry error issue(s) assigned");
  // Must NOT be folded into the incident line.
  expect(markdown).toContain("0 resolved, 0 assigned");
  db.close();
});

// Zero prints nothing: "0 Sentry error issues assigned" in a brief for someone
// with no Sentry connector reads as a measured zero, which it is not.
test("omits the error-issue line when it is zero", async () => {
  const db = freshDb();
  seedMe(db);
  const markdown = renderNegotiate(
    await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db)),
  );
  expect(markdown).not.toContain("Sentry error issue");
  db.close();
});
