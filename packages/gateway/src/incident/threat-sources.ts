import type { TriggerService } from "./trigger-sources.ts";

/**
 * The sources whose items are security threats (I75). A threat gets a record of its own, but it is not an outage: none of
 * them is in `trigger-sources.ts`, so whatever is built on that list treats a threat like any other item.
 */
export type ThreatService = "guardduty";

/** Whatever a stored record can be about: an outage or a threat. */
export type RecordSource = TriggerService | ThreatService;

export type ThreatSource = { readonly service: ThreatService; readonly type: string };

export const THREAT_SOURCES: readonly ThreatSource[] = Object.freeze([
  Object.freeze({ service: "guardduty", type: "threat" } as const),
]);

export function isThreatService(service: string): service is ThreatService {
  return THREAT_SOURCES.some((s) => s.service === service);
}

export function isThreatPair(service: string, type: string): service is ThreatService {
  return THREAT_SOURCES.some((s) => s.service === service && s.type === type);
}
