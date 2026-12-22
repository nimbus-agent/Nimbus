import { existsSync, readFileSync } from "node:fs";
import { parseNimbusTomlFleet } from "./fleet-toml/fleet-section.ts";
import {
  type FleetJobChecker,
  type FleetJobsResolved,
  resolveFleetJobs,
} from "./fleet-toml/resolve-jobs.ts";
import { DEFAULT_FLEET_CONFIG, type NimbusFleetToml } from "./fleet-toml/schema.ts";
import {
  fallbackMessage,
  getLayeredConfig,
  layerReadError,
  type SectionFallbackSink,
  sectionFallbackSink,
} from "./layered-config.ts";
import { type EffectiveSection, mergeLayerDocs, parseLayerDoc } from "./layered-merge.ts";
import { parseBool } from "./toml-primitives.ts";

export { parseNimbusTomlFleet } from "./fleet-toml/fleet-section.ts";
export { MAX_SWEEP_SUBJECTS, parseNimbusTomlFleetJobs } from "./fleet-toml/job-blocks.ts";
export {
  type FleetDisabledJob,
  type FleetDroppedJob,
  type FleetJobChecker,
  type FleetJobOrigin,
  type FleetJobsResolved,
  resolveFleetJobs,
} from "./fleet-toml/resolve-jobs.ts";
export {
  DEFAULT_FLEET_CONFIG,
  FleetConfigError,
  type FleetJobParamValue,
  type FleetJobSweepToml,
  type NimbusFleetJobToml,
  type NimbusFleetToml,
  SWEEP_KINDS,
  type SweepKind,
} from "./fleet-toml/schema.ts";

export type NimbusFleetLoad = { config: NimbusFleetToml } & FleetJobsResolved;

/**
 * The one `[fleet]` core. `raw === null` means no file.
 *
 * A malformed `[fleet]` TABLE throws rather than falling back to defaults. The CALLER
 * (`platform/assemble.ts`) catches, logs loudly and constructs no scheduler — so the gateway still
 * boots and the fleet is off. Crashing boot over an optional, default-off feature is
 * disproportionate; silently running a half-read config is worse. The refusal is recorded through
 * `onFallback` first, so `config explain` can report it. A bad JOB drops only itself, into
 * `dropped`, through `resolveFleetJobs`.
 */
function loadNimbusFleetFromText(
  raw: string | null,
  sections: () => readonly EffectiveSection[],
  check: FleetJobChecker | undefined,
  onFallback?: SectionFallbackSink,
): NimbusFleetLoad {
  if (raw === null) {
    return {
      config: DEFAULT_FLEET_CONFIG,
      jobs: [],
      origins: new Map(),
      disabled: [],
      dropped: [],
    };
  }
  let config: NimbusFleetToml;
  try {
    config = parseNimbusTomlFleet(raw);
  } catch (err) {
    onFallback?.(`refused: ${fallbackMessage(err)}`);
    throw err;
  }
  return { config, ...resolveFleetJobs(sections(), check) };
}

/** Single-file reader (tests). Production reads `loadNimbusFleetFromConfigDir`. */
export function loadNimbusFleetFromPath(
  tomlPath: string,
  check?: FleetJobChecker,
): NimbusFleetLoad {
  const text = existsSync(tomlPath) ? readFileSync(tomlPath, "utf8") : null;
  return loadNimbusFleetFromText(
    text,
    () =>
      mergeLayerDocs([parseLayerDoc({ kind: "base", id: "base", path: tomlPath }, text ?? "")])
        .sections,
    check,
  );
}

/** `[fleet]` over the layered snapshot (packs, base, active profile). Throws like the path door. */
export function loadNimbusFleetFromConfigDir(
  configDir: string,
  check?: FleetJobChecker,
): NimbusFleetLoad {
  const readError = layerReadError(configDir);
  if (readError !== undefined) {
    sectionFallbackSink(configDir, "fleet")(`refused: ${readError}`);
    throw new Error(readError);
  }
  const snapshot = getLayeredConfig(configDir).snapshot();
  return loadNimbusFleetFromText(
    snapshot.text,
    () => snapshot.doc.sections,
    check,
    sectionFallbackSink(configDir, "fleet"),
  );
}

export { parseBool };
