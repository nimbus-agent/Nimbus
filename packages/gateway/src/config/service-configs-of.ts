import type { ServiceConfig } from "../metrics/dora-config.ts";
import { loadNimbusServiceConfigsFromConfigDir } from "./nimbus-toml.ts";

/**
 * The owner's service configs, or an empty map when no config dir is wired. THROWS on a malformed `nimbus.toml`:
 * what that means is each caller's decision, and they decide differently on purpose. `handleMetricsStats` answers
 * `config_unreadable`, while `metrics.dora` and `deploy.preflight` load lazily inside their dispatcher, so theirs
 * is the generic 500.
 */
export function serviceConfigsOf(wired: {
  readonly configDir?: string | undefined;
}): Map<string, ServiceConfig> {
  return wired.configDir === undefined
    ? new Map<string, ServiceConfig>()
    : loadNimbusServiceConfigsFromConfigDir(wired.configDir);
}
