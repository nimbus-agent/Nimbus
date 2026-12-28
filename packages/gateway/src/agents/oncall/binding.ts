import type { ServiceConfig } from "../../metrics/dora-config.ts";
import type { OncallIncident, OncallServiceBinding } from "../_lib/oncall-types.ts";

/**
 * Which `ServiceConfig` — if any — claims this incident's PagerDuty service.
 *
 * Everything downstream of the incident is scoped through this: deploys by `nimbus_service_id`,
 * the change lane by the config's repo providers, chat by the service NAME. With no match there
 * is no scope, and the brief says so rather than rendering three empty sections that a reader
 * would take for "nothing happened".
 *
 * First match wins where two configs claim the same PagerDuty id. That is a misconfiguration
 * rather than a supported arrangement, and picking deterministically (config order) beats both
 * guessing and refusing — `dora-config.ts` does not reject it either, so refusing here would make
 * `oncall` stricter than the metrics that share the binding.
 */
export function resolveBinding(
  incident: OncallIncident,
  configs: readonly ServiceConfig[],
): { binding: OncallServiceBinding; cfg: ServiceConfig | null } {
  const pd = incident.pagerdutyServiceId;
  const cfg = pd === null ? undefined : configs.find((c) => c.pagerdutyServices.includes(pd));
  return {
    binding: { nimbusServiceId: cfg?.serviceId ?? null, pagerdutyServiceId: pd },
    cfg: cfg ?? null,
  };
}
