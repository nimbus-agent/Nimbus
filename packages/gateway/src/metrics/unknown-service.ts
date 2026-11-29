import type { ServiceConfig } from "./dora-config.ts";

/** Most ids named in an unknown-service refusal; the rest are counted, never listed. */
const MAX_LISTED_SERVICES = 25;

/**
 * The refusal text for a service id that has neither `[metrics.dora.<id>]` nor `[ci.service.<id>]`.
 * One wording for `metrics.dora`, `metrics.stats` and `deploy.preflight` (IPC, HTTP and every CLI
 * command over them), so a typo'd id never reads as a confident answer about a service that does
 * not exist. It names the configured ids: the likeliest fix is a one-letter correction.
 */
export function unknownServiceMessage(
  service: string,
  configs: ReadonlyMap<string, ServiceConfig>,
): string {
  const ids = [...configs.keys()].sort((a, b) => a.localeCompare(b));
  const listed = ids.slice(0, MAX_LISTED_SERVICES).join(", ");
  const more =
    ids.length > MAX_LISTED_SERVICES ? ` (+${ids.length - MAX_LISTED_SERVICES} more)` : "";
  const known = ids.length === 0 ? "none are configured" : `configured: ${listed}${more}`;
  return `unknown service "${service}" — ${known}; add [metrics.dora.${service}] or [ci.service.${service}] to nimbus.toml`;
}
