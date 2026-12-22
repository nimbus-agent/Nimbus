import { describe, expect, test } from "bun:test";
import { seedEpicWithServices } from "../premortem/cohort.test-helpers.ts";
import { runPremortem } from "./premortem.ts";
import {
  ctx,
  DAY_MS,
  fakeResolveServiceId,
  makeDb,
  NOW,
  seedDeploymentCorrelatedWithIncident,
} from "./testing/premortem.test-helpers.ts";

describe("runPremortem", () => {
  describe("incident coupling", () => {
    test("counts a deploy-incident correlation inside an epic's window, translated through the DORA service mapping", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-700",
        services: ["acme/orders"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      const histResolvedAtMs = NOW - 40 * DAY_MS;
      const histCreatedAtMs = NOW - 70 * DAY_MS;
      seedEpicWithServices(db, {
        key: "HIST-700",
        services: ["acme/orders"],
        resolvedAtMs: histResolvedAtMs,
        createdAtMs: histCreatedAtMs,
      });
      // The DORA config id is deliberately NOT the repo name — proving the
      // translation, not a same-string coincidence.
      seedDeploymentCorrelatedWithIncident(db, {
        service: "orders-svc-id",
        occurredAtMs: histCreatedAtMs + 5 * DAY_MS,
        idSuffix: "d1",
      });

      const brief = await runPremortem(
        { epicRef: "PROJ-700" },
        { ...ctx(db), resolveServiceId: fakeResolveServiceId({ "acme/orders": "orders-svc-id" }) },
      );

      const ic = brief.risks.find((r) => r.kind === "incident_coupling");
      expect(ic?.value).toBe(1);
      expect(ic?.summary).toContain("1 of 1");
    });

    test("is a named gap, not a fabricated zero, when no repo resolves to a configured DORA service", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-730",
        services: ["acme/unmapped"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      seedEpicWithServices(db, {
        key: "HIST-730",
        services: ["acme/unmapped"],
        resolvedAtMs: NOW - 40 * DAY_MS,
        createdAtMs: NOW - 70 * DAY_MS,
      });

      // No `resolveServiceId` in ctx at all.
      const brief = await runPremortem({ epicRef: "PROJ-730" }, ctx(db));

      const ic = brief.risks.find((r) => r.kind === "incident_coupling");
      expect(ic?.value).toBeNull();
      expect(ic?.summary).not.toMatch(/^0 of/);
      expect(ic?.summary.toLowerCase()).toContain("no deployment-service mapping");
    });

    test("excludes a correlation outside the epic's own window", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-710",
        services: ["acme/window-svc"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      const histResolvedAtMs = NOW - 40 * DAY_MS;
      const histCreatedAtMs = NOW - 70 * DAY_MS;
      seedEpicWithServices(db, {
        key: "HIST-710",
        services: ["acme/window-svc"],
        resolvedAtMs: histResolvedAtMs,
        createdAtMs: histCreatedAtMs,
      });
      // Correctly-mapped service, but AFTER the epic's own window closed —
      // if the window bound were neutered, this would erroneously count.
      seedDeploymentCorrelatedWithIncident(db, {
        service: "window-svc-id",
        occurredAtMs: histResolvedAtMs + 5 * DAY_MS,
        idSuffix: "outside",
      });

      const brief = await runPremortem(
        { epicRef: "PROJ-710" },
        {
          ...ctx(db),
          resolveServiceId: fakeResolveServiceId({ "acme/window-svc": "window-svc-id" }),
        },
      );

      const ic = brief.risks.find((r) => r.kind === "incident_coupling");
      expect(ic?.value).toBe(0);
      expect(ic?.summary).toMatch(/^0 of 1/);
    });

    test("excludes a correlation mapped to a different service", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-720",
        services: ["acme/orders2"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      const histResolvedAtMs = NOW - 40 * DAY_MS;
      const histCreatedAtMs = NOW - 70 * DAY_MS;
      seedEpicWithServices(db, {
        key: "HIST-720",
        services: ["acme/orders2"],
        resolvedAtMs: histResolvedAtMs,
        createdAtMs: histCreatedAtMs,
      });
      // Inside the window, but a DIFFERENT, unrelated resolved service id —
      // if the service filter were neutered, this would erroneously count.
      seedDeploymentCorrelatedWithIncident(db, {
        service: "unrelated-svc-id",
        occurredAtMs: histCreatedAtMs + 5 * DAY_MS,
        idSuffix: "wrong-service",
      });

      const brief = await runPremortem(
        { epicRef: "PROJ-720" },
        {
          ...ctx(db),
          resolveServiceId: fakeResolveServiceId({ "acme/orders2": "orders2-svc-id" }),
        },
      );

      const ic = brief.risks.find((r) => r.kind === "incident_coupling");
      expect(ic?.value).toBe(0);
      expect(ic?.summary).toMatch(/^0 of 1/);
    });

    test("is unmeasurable, not a degenerate-window zero, when the only cohort member has no created_at_ms", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-740",
        services: ["acme/nodate"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      const resolvedAtMs = NOW - 40 * DAY_MS;
      // No createdAtMs at all — the only cohort member, so nothing in this
      // cohort is ever actually queried (measured === 0).
      seedEpicWithServices(db, { key: "HIST-740", services: ["acme/nodate"], resolvedAtMs });
      // Sits EXACTLY at resolvedAtMs — the one instant a degenerate
      // `resolvedAtMs..resolvedAtMs` window would still (mis)match, were
      // that fallback still in place.
      seedDeploymentCorrelatedWithIncident(db, {
        service: "nodate-svc-id",
        occurredAtMs: resolvedAtMs,
        idSuffix: "exact",
      });

      const brief = await runPremortem(
        { epicRef: "PROJ-740" },
        { ...ctx(db), resolveServiceId: fakeResolveServiceId({ "acme/nodate": "nodate-svc-id" }) },
      );

      const ic = brief.risks.find((r) => r.kind === "incident_coupling");
      // Not a measured `0` (nothing was actually queried) and not a
      // coincidental match on the degenerate single-instant window either.
      expect(ic?.value).toBeNull();
      expect(ic?.summary.toLowerCase()).toContain("no deployment-service mapping");
    });

    test("skips a cohort member whose services don't resolve, while still counting one that does", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-750",
        services: ["acme/mixed-a"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      const histACreatedAtMs = NOW - 50 * DAY_MS;
      const histAResolvedAtMs = NOW - 30 * DAY_MS;
      seedEpicWithServices(db, {
        key: "HIST-750A",
        services: ["acme/mixed-a"],
        resolvedAtMs: histAResolvedAtMs,
        createdAtMs: histACreatedAtMs,
      });
      // Shares a DIFFERENT service with the (overridden) target — enters the
      // cohort, but its own service has no entry in the resolver's map.
      seedEpicWithServices(db, {
        key: "HIST-750B",
        services: ["acme/mixed-b"],
        resolvedAtMs: NOW - 35 * DAY_MS,
        createdAtMs: NOW - 55 * DAY_MS,
      });
      seedDeploymentCorrelatedWithIncident(db, {
        service: "mixed-a-svc-id",
        occurredAtMs: histACreatedAtMs + 5 * DAY_MS,
        idSuffix: "mixed-a",
      });

      const brief = await runPremortem(
        { epicRef: "PROJ-750", serviceOverrides: ["acme/mixed-a", "acme/mixed-b"] },
        {
          ...ctx(db),
          resolveServiceId: fakeResolveServiceId({ "acme/mixed-a": "mixed-a-svc-id" }),
        },
      );

      expect(brief.cohort.members.map((m) => m.key).sort()).toEqual(["HIST-750A", "HIST-750B"]);
      const ic = brief.risks.find((r) => r.kind === "incident_coupling");
      // Only HIST-750A (resolvable + correlated) was actually MEASURED;
      // HIST-750B was skipped (never queried), so the rate denominates on 1
      // measured epic, not the full 2-member cohort — "1 of 1" (100%), with
      // the skipped epic noted separately, never folded into a "1 of 2 (50%)"
      // rate that would imply both were checked.
      expect(ic?.value).toBe(1);
      expect(ic?.summary).toContain("1 of 1 comparable epics (100%)");
      expect(ic?.summary).not.toContain("1 of 2 comparable epics (50%)");
      expect(ic?.summary.toLowerCase()).toContain("could not be checked");
    });

    test("is unmeasurable when a resolver is configured but nothing in the cohort maps to it", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-760",
        services: ["acme/nomap"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      seedEpicWithServices(db, {
        key: "HIST-760",
        services: ["acme/nomap"],
        resolvedAtMs: NOW - 40 * DAY_MS,
        createdAtMs: NOW - 70 * DAY_MS,
      });

      // The resolver IS configured (unlike the "no resolveServiceId at all"
      // test above) — it simply maps nothing this cohort touches.
      const brief = await runPremortem(
        { epicRef: "PROJ-760" },
        {
          ...ctx(db),
          resolveServiceId: fakeResolveServiceId({ "acme/unrelated-config": "unrelated-svc" }),
        },
      );

      const ic = brief.risks.find((r) => r.kind === "incident_coupling");
      expect(ic?.value).toBeNull();
      expect(ic?.summary.toLowerCase()).toContain("no deployment-service mapping");
    });
  });

  describe("honesty rules 1 and 2", () => {
    test("rule 1 fires when the cohort's history span is short", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-810",
        services: ["acme/shorthist"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      // Oldest cohort epic closed only 10 days ago — well under the 180-day floor.
      seedEpicWithServices(db, {
        key: "HIST-810",
        services: ["acme/shorthist"],
        resolvedAtMs: NOW - 10 * DAY_MS,
        createdAtMs: NOW - 20 * DAY_MS,
      });

      const brief = await runPremortem({ epicRef: "PROJ-810" }, ctx(db));

      expect(
        brief.gaps.some(
          (g) => g.detail.includes("oldest closed") && g.detail.includes("short history"),
        ),
      ).toBe(true);
    });

    test("rule 1 stays silent when the cohort's history span is deep", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-811",
        services: ["acme/deephist"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      seedEpicWithServices(db, {
        key: "HIST-811",
        services: ["acme/deephist"],
        resolvedAtMs: NOW - 200 * DAY_MS,
        createdAtMs: NOW - 230 * DAY_MS,
      });

      const brief = await runPremortem({ epicRef: "PROJ-811" }, ctx(db));

      expect(brief.gaps.some((g) => g.detail.includes("short history"))).toBe(false);
    });

    test("rule 2 fires when a cohort source has a truncated body, and names both possible causes", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-820",
        services: ["acme/truncated"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      seedEpicWithServices(db, {
        key: "HIST-820",
        services: ["acme/truncated"],
        resolvedAtMs: NOW - 40 * DAY_MS,
        createdAtMs: NOW - 70 * DAY_MS,
      });
      db.run(
        `UPDATE item SET body_complete = 0 WHERE service = 'jira' AND external_id = 'HIST-820'`,
      );

      const brief = await runPremortem({ epicRef: "PROJ-820" }, ctx(db));

      const truncationGap = brief.gaps.find((g) => g.detail.includes("1 of 1 source"));
      expect(truncationGap).toBeDefined();
      expect(truncationGap?.detail).toContain("never re-synced");
      expect(truncationGap?.detail).toContain("below `full` depth");
    });

    test("rule 2 stays silent when nothing in the cohort is truncated", async () => {
      const db = makeDb();
      seedEpicWithServices(db, {
        key: "PROJ-821",
        services: ["acme/nottruncated"],
        resolvedAtMs: NOW - 5 * DAY_MS,
        createdAtMs: NOW - 15 * DAY_MS,
      });
      seedEpicWithServices(db, {
        key: "HIST-821",
        services: ["acme/nottruncated"],
        resolvedAtMs: NOW - 40 * DAY_MS,
        createdAtMs: NOW - 70 * DAY_MS,
      });
      // `seedEpicWithServices` never sets a body, so `body_complete` defaults
      // to 0 (see `item-store.ts`) — this test needs the cohort's OWN member
      // item (the epic, not its children) to genuinely carry a complete body.
      db.run(
        `UPDATE item SET body = 'full body text', body_complete = 1
          WHERE service = 'jira' AND external_id = 'HIST-821'`,
      );

      const brief = await runPremortem({ epicRef: "PROJ-821" }, ctx(db));

      expect(brief.gaps.some((g) => g.detail.includes("truncated body"))).toBe(false);
    });
  });
});
