import {
  layeredConfigText,
  type SectionFallbackSink,
  sectionFallbackSink,
} from "./layered-config.ts";
import { forEachKeyValueInSection, parseString } from "./toml-primitives.ts";

/** `[monitoring]`: how alerts of monitoring tools are read. */
export type NimbusMonitoringToml = {
  /** The alert label that names the service. It becomes part of a query, so only a label name is taken. */
  readonly serviceLabel: string;
};

const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;

export const DEFAULT_MONITORING_CONFIG: NimbusMonitoringToml = Object.freeze({
  serviceLabel: "service",
});

export function parseNimbusTomlMonitoring(
  source: string,
  onFallback?: SectionFallbackSink,
): NimbusMonitoringToml {
  let serviceLabel = DEFAULT_MONITORING_CONFIG.serviceLabel;
  forEachKeyValueInSection(source, "[monitoring]", (key, valRaw) => {
    if (key !== "service_label") return;
    const label = parseString(valRaw);
    if (LABEL_NAME.test(label)) {
      serviceLabel = label;
      return;
    }
    onFallback?.(
      `[monitoring].service_label must be a label name of letters, digits and "_" (got: ${valRaw}); using "${serviceLabel}"`,
    );
  });
  return Object.freeze({ serviceLabel });
}

/** `[monitoring]` over the layered snapshot (packs, base, active profile). */
export function loadNimbusMonitoringFromConfigDir(configDir: string): NimbusMonitoringToml {
  const raw = layeredConfigText(configDir);
  if (raw === null) return DEFAULT_MONITORING_CONFIG;
  return parseNimbusTomlMonitoring(raw, sectionFallbackSink(configDir, "monitoring"));
}
