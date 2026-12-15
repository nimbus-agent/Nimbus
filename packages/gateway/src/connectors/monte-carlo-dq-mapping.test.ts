import { describe, expect, test } from "bun:test";

import {
  checkedMonteCarloAlertUrl,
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

describe("mapMonteCarloIncidentToItem — the connector's alert url", () => {
  const PAGE = `https://getmontecarlo.com/alerts/${UUID}`;
  const OTHER = "0b1c2d3e-4f50-4617-8899-aabbccddeeff";

  test("a well-formed alert url whose UUID is the incident id is stored", () => {
    const item = mapMonteCarloIncidentToItem({ incidentId: UUID, url: PAGE }, CTX);
    expect(item?.url).toBe(PAGE);
    expect(item?.canonicalUrl).toBe(PAGE);
  });

  test("the url's query, fragment and trailing slash are dropped from the stored URL", () => {
    for (const url of [`${PAGE}?utm_source=webhook`, `${PAGE}/`, `${PAGE}/?event=1#x`]) {
      expect(mapMonteCarloIncidentToItem({ incidentId: UUID, url }, CTX)?.url).toBe(PAGE);
    }
  });

  test("an upper-case UUID in the url is stored lower-cased", () => {
    const url = `https://getmontecarlo.com/alerts/${UUID.toUpperCase()}`;
    expect(mapMonteCarloIncidentToItem({ incidentId: UUID, url }, CTX)?.url).toBe(PAGE);
  });

  test("a url naming another incident's UUID is never stored; the URL is built from incidentId", () => {
    const url = `https://getmontecarlo.com/alerts/${OTHER}`;
    expect(mapMonteCarloIncidentToItem({ incidentId: UUID, url }, CTX)?.url).toBe(PAGE);
    expect(mapMonteCarloIncidentToItem({ incidentId: "42", url }, CTX)?.url).toBeNull();
  });

  test.each([
    ["another host", `https://evil.example/alerts/${UUID}`],
    ["a look-alike subdomain", `https://getmontecarlo.com.evil.example/alerts/${UUID}`],
    ["a UI subdomain", `https://app.getmontecarlo.com/alerts/${UUID}`],
    ["http", `http://getmontecarlo.com/alerts/${UUID}`],
    ["an explicit port", `https://getmontecarlo.com:8443/alerts/${UUID}`],
    ["credentials", `https://user@getmontecarlo.com/alerts/${UUID}`],
    ["a non-alerts path", `https://getmontecarlo.com/monitors/${UUID}`],
    ["a sub-path", `https://getmontecarlo.com/alerts/${UUID}/events`],
    ["a non-UUID id", "https://getmontecarlo.com/alerts/42"],
    ["unparseable text", "not a url"],
    ["the empty string", ""],
  ])("a url with %s falls back to the URL built from incidentId", (_label, url) => {
    const item = mapMonteCarloIncidentToItem({ incidentId: UUID, url }, CTX);
    expect(item?.url).toBe(PAGE);
    expect(item?.canonicalUrl).toBe(PAGE);
  });

  test("a null or absent url falls back to the URL built from incidentId", () => {
    expect(mapMonteCarloIncidentToItem({ incidentId: UUID, url: null }, CTX)?.url).toBe(PAGE);
    expect(mapMonteCarloIncidentToItem({ incidentId: UUID, url: 7 }, CTX)?.url).toBe(PAGE);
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

describe("checkedMonteCarloAlertUrl", () => {
  const PAGE = `https://getmontecarlo.com/alerts/${UUID}`;

  test.each([
    ["the page", PAGE],
    ["a utm query", `${PAGE}?utm_source=webhook`],
    ["a trailing slash", `${PAGE}/`],
    ["a query and fragment", `${PAGE}?event=1#x`],
    ["an upper-case UUID", `https://getmontecarlo.com/alerts/${UUID.toUpperCase()}`],
    ["an upper-case host", `https://GetMonteCarlo.com/alerts/${UUID}`],
  ])("accepts %s and returns the bare page", (_label, url) => {
    expect(checkedMonteCarloAlertUrl(url, UUID)).toBe(PAGE);
  });

  test("accepts an upper-case incident id that names the same UUID", () => {
    expect(checkedMonteCarloAlertUrl(PAGE, UUID.toUpperCase())).toBe(PAGE);
  });

  test.each([
    ["null", null],
    [
      "another incident's UUID",
      "https://getmontecarlo.com/alerts/0b1c2d3e-4f50-4617-8899-aabbccddeeff",
    ],
    ["another host", `https://evil.example/alerts/${UUID}`],
    ["a look-alike host", `https://getmontecarlo.com.evil.example/alerts/${UUID}`],
    ["a subdomain", `https://app.getmontecarlo.com/alerts/${UUID}`],
    ["http", `http://getmontecarlo.com/alerts/${UUID}`],
    ["a port", `https://getmontecarlo.com:8443/alerts/${UUID}`],
    ["credentials", `https://user:pw@getmontecarlo.com/alerts/${UUID}`],
    ["a password alone", `https://:pw@getmontecarlo.com/alerts/${UUID}`],
    ["a non-alerts path", `https://getmontecarlo.com/monitors/${UUID}`],
    ["a sub-path", `https://getmontecarlo.com/alerts/${UUID}/events`],
    ["a non-UUID id", "https://getmontecarlo.com/alerts/42"],
    ["unparseable text", "not a url"],
  ])("rejects %s", (_label, url) => {
    expect(checkedMonteCarloAlertUrl(url, UUID)).toBeNull();
  });
});
