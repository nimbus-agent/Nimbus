import { describe, expect, test } from "bun:test";

import {
  MONTE_CARLO_ALERT_PAGE_BASE,
  mapMonteCarloIncidentToItem,
  monteCarloIncidentPageUrl,
} from "./monte-carlo-dq-mapping.ts";

const CTX = { syncedAt: 1_700_000_000_000 };
const UUID = "f83867b6-8f25-428b-807c-08518f63384c";

describe("mapMonteCarloIncidentToItem", () => {
  test("returns null when incidentId is missing", () => {
    expect(mapMonteCarloIncidentToItem({}, CTX)).toBeNull();
    expect(mapMonteCarloIncidentToItem({ status: "open" }, CTX)).toBeNull();
  });

  test("returns null when incidentId is empty string", () => {
    expect(mapMonteCarloIncidentToItem({ incidentId: "" }, CTX)).toBeNull();
  });

  test("returns null for non-object input", () => {
    expect(mapMonteCarloIncidentToItem(null, CTX)).toBeNull();
    expect(mapMonteCarloIncidentToItem("string", CTX)).toBeNull();
    expect(mapMonteCarloIncidentToItem(42, CTX)).toBeNull();
  });

  test("maps a full incident to a data_quality_test item", () => {
    const raw = {
      incidentId: "42",
      monitoredTable: "ANALYTICS.PUBLIC.REVENUE",
      status: "open",
      severity: "high",
    };
    const item = mapMonteCarloIncidentToItem(raw, CTX);
    expect(item).not.toBeNull();
    expect(item?.service).toBe("montecarlo");
    expect(item?.type).toBe("data_quality_test");
    expect(item?.externalId).toBe("montecarlo:42");
  });

  test("normalizes monitoredTable into monitoredDataModelKeys", () => {
    const raw = {
      incidentId: "42",
      monitoredTable: "ANALYTICS.PUBLIC.REVENUE",
      status: "open",
      severity: "high",
    };
    const item = mapMonteCarloIncidentToItem(raw, CTX);
    expect(item?.metadata["monitoredDataModelKeys"]).toEqual(["analytics.public.revenue"]);
  });

  test("monitoredDataModelKeys is empty when monitoredTable is absent", () => {
    const raw = { incidentId: "99", status: "fixed" };
    const item = mapMonteCarloIncidentToItem(raw, CTX);
    expect(item?.metadata["monitoredDataModelKeys"]).toEqual([]);
  });

  test("monitoredDataModelKeys is empty when monitoredTable normalizes to null", () => {
    const raw = { incidentId: "10", monitoredTable: '.""..' };
    const item = mapMonteCarloIncidentToItem(raw, CTX);
    expect(item?.metadata["monitoredDataModelKeys"]).toEqual([]);
  });

  test("stores status, severity, firstSeenAt in metadata", () => {
    const raw = {
      incidentId: "7",
      status: "open",
      severity: "high",
      firstSeenAt: "2024-01-15T10:00:00Z",
    };
    const item = mapMonteCarloIncidentToItem(raw, CTX);
    expect(item?.metadata["status"]).toBe("open");
    expect(item?.metadata["severity"]).toBe("high");
    expect(item?.metadata["firstSeenAt"]).toBe("2024-01-15T10:00:00Z");
  });

  test("modifiedAt is parsed from firstSeenAt when provided", () => {
    const raw = {
      incidentId: "8",
      firstSeenAt: "2024-03-01T00:00:00Z",
    };
    const item = mapMonteCarloIncidentToItem(raw, CTX);
    expect(item?.modifiedAt).toBe(Date.parse("2024-03-01T00:00:00Z"));
  });

  test("modifiedAt falls back to syncedAt when firstSeenAt is absent", () => {
    const raw = { incidentId: "9" };
    const item = mapMonteCarloIncidentToItem(raw, CTX);
    expect(item?.modifiedAt).toBe(CTX.syncedAt);
  });

  test("syncedAt is passed through from context", () => {
    const raw = { incidentId: "11" };
    const item = mapMonteCarloIncidentToItem(raw, CTX);
    expect(item?.syncedAt).toBe(CTX.syncedAt);
  });

  test("an incident whose id is a UUID carries its Monte Carlo page as url and canonicalUrl", () => {
    const item = mapMonteCarloIncidentToItem({ incidentId: UUID }, CTX);
    expect(item?.url).toBe(`https://getmontecarlo.com/alerts/${UUID}`);
    expect(item?.canonicalUrl).toBe(item?.url ?? "missing");
  });

  test("an upper-case UUID is lower-cased in the URL, the external id keeps the provider's spelling", () => {
    const item = mapMonteCarloIncidentToItem({ incidentId: UUID.toUpperCase() }, CTX);
    expect(item?.url).toBe(`https://getmontecarlo.com/alerts/${UUID}`);
    expect(item?.canonicalUrl).toBe(`https://getmontecarlo.com/alerts/${UUID}`);
    expect(item?.externalId).toBe(`montecarlo:${UUID.toUpperCase()}`);
  });

  test("an incident whose id is not a UUID gets no URL", () => {
    const item = mapMonteCarloIncidentToItem({ incidentId: "42" }, CTX);
    expect(item?.url).toBeNull();
    expect(item?.canonicalUrl).toBeNull();
  });
});

describe("monteCarloIncidentPageUrl", () => {
  test("builds the documented alert page from a UUID", () => {
    expect(MONTE_CARLO_ALERT_PAGE_BASE).toBe("https://getmontecarlo.com/alerts/");
    expect(monteCarloIncidentPageUrl(UUID)).toBe(`${MONTE_CARLO_ALERT_PAGE_BASE}${UUID}`);
  });

  test("lower-cases a mixed-case UUID", () => {
    expect(monteCarloIncidentPageUrl("F83867B6-8f25-428B-807c-08518F63384C")).toBe(
      `${MONTE_CARLO_ALERT_PAGE_BASE}${UUID}`,
    );
  });

  test.each([
    ["a number", "42"],
    ["a traversal", "../etc"],
    ["a path", "a/b"],
    ["a UUID with a sub-path", `${UUID}/x`],
    ["a UUID with a query", `${UUID}?x=1`],
    ["a UUID with a leading space", ` ${UUID}`],
    ["a UUID with a trailing newline", `${UUID}\n`],
    ["a UUID with a trailing space", `${UUID} `],
    ["a UUID with a fragment", `${UUID}#x`],
    ["a non-hex character in UUID shape", "g83867b6-8f25-428b-807c-08518f63384c"],
    ["a UUID without hyphens", "f83867b68f25428b807c08518f63384c"],
    ["a UUID missing a group", "f83867b6-8f25-428b-807c"],
    ["the empty string", ""],
  ])("never builds a URL from %s", (_label, id) => {
    expect(monteCarloIncidentPageUrl(id)).toBeNull();
  });
});
