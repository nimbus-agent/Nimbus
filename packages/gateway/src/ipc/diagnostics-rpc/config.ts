/** `config.validate` and `config.explain`: the effective, layered configuration and what is wrong with it. */

import { basename } from "node:path";
import { formatUnknownSetting, unknownSettings } from "@nimbus-dev/registry-format/known-settings";
import { CATALOG_AGENT_NAMES } from "../../catalog/agent-catalog.ts";
import { describeAgentVisibility, resolveAgentVisibility } from "../../catalog/agent-visibility.ts";
import { explainConfig } from "../../config/config-explain.ts";
import { getLayeredConfig, type LayeredConfig } from "../../config/layered-config.ts";
import { asRecord } from "../../connectors/unknown-record.ts";
import { describeSourceMapping, resolveSourceMapping } from "../../sources/source-mapping.ts";
import { DiagnosticsRpcError } from "../diagnostics-rpc-error.ts";
import type { DiagnosticsRpcContext, DiagnosticsRpcOutcome } from "./context.ts";

const WARNINGS_MAX = 20;

/**
 * The tables and keys of the base and profile files that nothing reads, each file's under its base
 * name. Packs and the team layer are not judged: they are not the user's to correct.
 */
function unknownSettingWarnings(reader: LayeredConfig): string[] {
  const all = new Set<string>();
  for (const { layer, text } of reader.userLayerTexts()) {
    for (const unknown of unknownSettings(text)) {
      all.add(`${basename(layer.path)}: ${formatUnknownSetting(unknown)}`);
    }
  }
  const warnings = [...all];
  if (warnings.length <= WARNINGS_MAX) return warnings;
  return [...warnings.slice(0, WARNINGS_MAX), `and ${String(warnings.length - WARNINGS_MAX)} more`];
}

/**
 * What is wrong with the user's config files: an error is a layer that cannot be read; a warning is
 * a table or key nothing reads. A warning never makes `ok` false: the key may come from a newer
 * Nimbus, and the settings that are right must keep working.
 */
export function rpcConfigValidate(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const reader = getLayeredConfig(ctx.configDir);
  const snap = reader.snapshot();
  const errors = snap.layers
    .filter((l) => l.readError !== undefined)
    .map((l) => `could not read ${l.layer.path}: ${l.readError ?? ""}`);
  const userLayerExists = snap.layers.some(
    (l) => l.exists && (l.layer.kind === "base" || l.layer.kind === "profile"),
  );
  if (!userLayerExists) {
    if (errors.length === 0) errors.push("nimbus.toml not found");
    return { kind: "hit", value: { ok: false, errors, warnings: [] } };
  }
  const warnings = unknownSettingWarnings(reader);
  return { kind: "hit", value: { ok: errors.length === 0, errors, warnings } };
}

export function rpcConfigExplain(
  params: unknown,
  ctx: DiagnosticsRpcContext,
): DiagnosticsRpcOutcome {
  const path = asRecord(params)?.["path"];
  if (path !== undefined && typeof path !== "string") {
    throw new DiagnosticsRpcError(-32602, "config.explain: path must be a string");
  }
  const reader = getLayeredConfig(ctx.configDir);
  return {
    kind: "hit",
    value: explainConfig(reader, path, undefined, {
      ...(ctx.fleetJobCheck === undefined ? {} : { fleetJobCheck: ctx.fleetJobCheck }),
      agentVisibilityNotes: () =>
        describeAgentVisibility(resolveAgentVisibility(reader.snapshot(), CATALOG_AGENT_NAMES)),
      sourceMappingNotes: () => describeSourceMapping(resolveSourceMapping(reader.snapshot())),
    }),
  };
}

export function buildConfigLayers(ctx: DiagnosticsRpcContext): unknown {
  const reader = getLayeredConfig(ctx.configDir);
  const snap = reader.snapshot();
  return {
    runningProfile: reader.profile.name,
    // Where the running name came from: a restart re-resolves only a marker/default profile.
    runningProfileSource: reader.profile.source,
    markerProfile: reader.markerProfile(),
    // BASENAMES only: diag.snapshot is LAN-callable and renderer-exposed, and an absolute config
    // path carries the username. `config.explain` (LAN-forbidden) keeps the full path.
    layers: snap.layers.map((l) => ({
      kind: l.layer.kind,
      id: l.layer.id,
      path: basename(l.layer.path),
      exists: l.exists,
      // An fs error message can quote the path it failed on; keep it to the basename too.
      ...(l.readError !== undefined
        ? { readError: l.readError.replaceAll(l.layer.path, basename(l.layer.path)) }
        : {}),
    })),
    // The pack store makes every reason and the list error basename-safe, so these carry no path.
    activePacks: [...snap.activePacks],
    skippedPacks: snap.skippedPacks.map((p) => ({ packId: p.packId, reason: p.reason })),
    ...(snap.packListError !== undefined ? { packListError: snap.packListError } : {}),
    // What the RUNNING fleet used. Basenames only, and a path quoted inside a reason is cut to its
    // basename too, the same rule as `readError` above.
    droppedFleetJobs: (ctx.fleetDroppedJobs?.() ?? []).map((d) => ({
      name: d.name,
      layerKind: d.layer.kind,
      layerId: d.layer.id,
      file: basename(d.layer.path),
      reason: d.reason.replaceAll(d.layer.path, basename(d.layer.path)),
    })),
  };
}
