import { expect, test } from "bun:test";

import { isThreatPair, isThreatService, THREAT_SOURCES } from "./threat-sources.ts";
import { isTriggerPair, isTriggerService, TRIGGER_TYPES } from "./trigger-sources.ts";

test("a threat of GuardDuty is a threat and nothing else of it", () => {
  expect(isThreatPair("guardduty", "threat")).toBe(true);
  expect(isThreatPair("guardduty", "alert")).toBe(false);
  expect(isThreatPair("wiz", "threat")).toBe(false);
  expect(isThreatService("guardduty")).toBe(true);
  expect(isThreatService("pagerduty")).toBe(false);
});

test("no source of threats is a source of outages", () => {
  for (const { service, type } of THREAT_SOURCES) {
    expect(isTriggerService(service)).toBe(false);
    expect(isTriggerPair(service, type)).toBe(false);
    expect(TRIGGER_TYPES).not.toContain(type);
  }
});
