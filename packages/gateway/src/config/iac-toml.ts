import {
  layeredConfigText,
  type SectionFallbackSink,
  sectionFallbackSink,
} from "./layered-config.ts";
import { isTableHeader, parseString, splitKeyValue, stripComment } from "./toml-primitives.ts";

/**
 * `[iac]` - IaC approval settings (Phase 8 S5c). `cost_estimator` picks what the Terraform apply
 * approval shows beside the plan: `history` (default; S5b's local cost context only) or `infracost`
 * (also a sandboxed Infracost estimate). A bad value falls back to `history`, reported through
 * `sectionFallbackSink`. Only the exact `[iac]` header opens the table; `[iac.drift]` is its own.
 */
export type IacCostEstimator = "history" | "infracost";

export type NimbusIacToml = {
  readonly costEstimator: IacCostEstimator;
};

export function defaultIacConfig(): NimbusIacToml {
  return Object.freeze({ costEstimator: "history" });
}

export function parseNimbusTomlIac(
  source: string,
  onFallback?: SectionFallbackSink,
): NimbusIacToml {
  let costEstimator: IacCostEstimator = "history";
  let inSection = false;
  for (const line of source.split(/\r?\n/)) {
    const trimmed = stripComment(line).trim();
    if (isTableHeader(trimmed)) {
      inSection = trimmed === "[iac]";
      continue;
    }
    if (!inSection || trimmed === "") continue;
    const kv = splitKeyValue(trimmed);
    if (kv?.key !== "cost_estimator") continue;
    const v = parseString(kv.valRaw);
    if (v === "history" || v === "infracost") costEstimator = v;
    else
      onFallback?.(
        `[iac].cost_estimator must be "history" or "infracost" (got: ${kv.valRaw}); using history`,
      );
  }
  return Object.freeze({ costEstimator });
}

/** `[iac]` over the layered snapshot (packs, base, active profile). */
export function loadNimbusIacFromConfigDir(configDir: string): NimbusIacToml {
  const raw = layeredConfigText(configDir);
  if (raw === null) return defaultIacConfig();
  return parseNimbusTomlIac(raw, sectionFallbackSink(configDir, "iac"));
}
