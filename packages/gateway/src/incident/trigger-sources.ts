/**
 * The closed registry of incident trigger sources (Phase 10 IC3, incident-engine spec § 5.3). A trigger item is
 * an item of one of these `(service, type)` pairs. This is the only place the pairs are written in
 * the incident engine; `incident_record.trigger_service` has no CHECK (SQLite cannot alter one in place), so
 * another source is a change here plus a test, not a migration.
 */
export type TriggerService =
  | "pagerduty"
  | "jira"
  | "sentry"
  | "montecarlo"
  | "bigeye"
  | "prometheus"
  | "grafana"
  | "datadog"
  | "cloudwatch";

/**
 * What a source is to an outage. `paging`: it calls somebody. `monitoring`: it watches, and its alert may be
 * about an outage somebody was already called for, so `alert-decider.ts` decides whether it gets a record.
 * `signal`: a qualifying item gets one by itself, like a page.
 */
export type TriggerClass = "paging" | "monitoring" | "signal";

export type TriggerSource = {
  readonly service: TriggerService;
  readonly type: string;
  readonly class: TriggerClass;
  /** Its items say neither how bad nor where: only one the owner linked to a service opens a record by itself. */
  readonly onlyLinked?: true;
};

export const TRIGGER_SOURCES: readonly TriggerSource[] = Object.freeze([
  Object.freeze({ service: "pagerduty", type: "incident", class: "paging" }),
  Object.freeze({ service: "jira", type: "alert", class: "paging" }),
  Object.freeze({ service: "sentry", type: "error_issue", class: "signal" }),
  Object.freeze({ service: "montecarlo", type: "data_quality_test", class: "signal" }),
  Object.freeze({ service: "bigeye", type: "data_quality_test", class: "signal" }),
  Object.freeze({ service: "prometheus", type: "alert", class: "monitoring" }),
  Object.freeze({ service: "grafana", type: "alert", class: "monitoring" }),
  Object.freeze({ service: "datadog", type: "alert", class: "monitoring" }),
  Object.freeze({ service: "cloudwatch", type: "alert", class: "monitoring", onlyLinked: true }),
] as const);

/** Keyed by the union, so a service missing from the registry is a type error, not a runtime miss. */
const TYPE_OF: Readonly<Record<TriggerService, string>> = Object.freeze({
  pagerduty: "incident",
  jira: "alert",
  sentry: "error_issue",
  montecarlo: "data_quality_test",
  bigeye: "data_quality_test",
  prometheus: "alert",
  grafana: "alert",
  datadog: "alert",
  cloudwatch: "alert",
});

export const TRIGGER_SERVICES: readonly TriggerService[] = Object.freeze(
  TRIGGER_SOURCES.map((s) => s.service),
);

export function isTriggerService(service: string): service is TriggerService {
  return TRIGGER_SOURCES.some((s) => s.service === service);
}

export function servicesOfClass(c: TriggerClass): readonly TriggerService[] {
  return TRIGGER_SOURCES.filter((s) => s.class === c).map((s) => s.service);
}

export function triggerClassOf(service: TriggerService): TriggerClass {
  return (TRIGGER_SOURCES.find((s) => s.service === service) as TriggerSource).class;
}

export function opensOnlyWhenLinked(service: TriggerService): boolean {
  return TRIGGER_SOURCES.some((s) => s.service === service && s.onlyLinked === true);
}

/** The item `type` of a trigger service. */
export function triggerTypeOf(service: TriggerService): string {
  return TYPE_OF[service];
}

export function isTriggerPair(service: string, type: string): service is TriggerService {
  return TRIGGER_SOURCES.some((s) => s.service === service && s.type === type);
}

/** The item types of every trigger source, de-duplicated (`data_quality_test` is shared). */
export const TRIGGER_TYPES: readonly string[] = Object.freeze([
  ...new Set(TRIGGER_SOURCES.map((s) => s.type)),
]);
