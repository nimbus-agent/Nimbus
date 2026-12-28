/** `fleet status` and `fleet list`: the configuration, and each job's last-run state. */

import { stripControlChars } from "../../lib/strip-control-chars.ts";
import { FLEET_EXIT_CODES } from "./exit-codes.ts";
import type {
  FleetDisabledListEntryShape,
  FleetIpc,
  FleetJobListEntryShape,
  FleetLayerShape,
  FleetStatusResultShape,
  OutcomeSink,
} from "./wire-types.ts";

function layerLabel(l: FleetLayerShape): string {
  return `${stripControlChars(l.kind)}:${stripControlChars(l.id)}`;
}

export async function runStatus(c: FleetIpc, json: boolean, sink: OutcomeSink): Promise<number> {
  const r = (await c.call("fleet.status", {})) as FleetStatusResultShape;
  if (json) {
    sink.out(`${JSON.stringify(r)}\n`);
    return FLEET_EXIT_CODES.ok;
  }
  const dropped = (r.droppedJobs ?? []).map(
    (d) =>
      `  [error] job ${stripControlChars(d.name ?? "(unnamed)")} dropped (${layerLabel(d.layer)}, ${stripControlChars(d.layer.path)}): ${stripControlChars(d.reason)}`,
  );
  sink.out(
    `${[
      `fleet: ${r.enabled ? "enabled" : "disabled"} (${r.running ? "running" : "not running"})`,
      `  jobs configured:    ${r.jobsConfigured}`,
      ...(r.jobsDisabled == null ? [] : [`  jobs disabled:      ${r.jobsDisabled}`]),
      `  requires AC power:  ${r.requireAcPower}`,
      `  min idle seconds:   ${r.minIdleSeconds}`,
      `  allow remote:       ${r.allowRemote} (budget ${r.remoteCallBudget})`,
      `  retention days:     ${r.retentionDays}`,
      `  host power:         ${r.probe.power}`,
      `  host idle ms:       ${r.probe.idleMs ?? "unknown"}`,
      ...dropped,
    ].join("\n")}\n`,
  );
  return FLEET_EXIT_CODES.ok;
}

/**
 * A `fleet list` row's sweep suffix, or `""` for a config-named job. Read with `== null` on purpose:
 * a pre-sweep gateway omits the field entirely (see `FleetJobListEntryShape.sweep`).
 */
function sweepColumn(sweep: FleetJobListEntryShape["sweep"]): string {
  if (sweep == null) return "";
  const empty = sweep.emptyReason === null ? "" : `  empty: ${sweep.emptyReason}`;
  const warning =
    sweep.rotationExceedsRetention === true
      ? "  WARNING: a full rotation outlasts retention; this sweep cannot report movement"
      : "";
  return `  sweep=${sweep.kind} max=${sweep.maxSubjects} total=${sweep.subjectsTotal ?? "?"}${empty}${warning}`;
}

export async function runList(c: FleetIpc, json: boolean, sink: OutcomeSink): Promise<number> {
  const r = (await c.call("fleet.list", {})) as {
    jobs: readonly FleetJobListEntryShape[];
    disabled?: readonly FleetDisabledListEntryShape[];
  };
  if (json) {
    sink.out(`${JSON.stringify(r)}\n`);
    return FLEET_EXIT_CODES.ok;
  }
  const disabled = r.disabled ?? [];
  if (r.jobs.length === 0 && disabled.length === 0) {
    sink.out("no fleet jobs configured\n");
    return FLEET_EXIT_CODES.ok;
  }
  for (const j of r.jobs) {
    const last =
      j.state?.lastSuccessAt != null ? new Date(j.state.lastSuccessAt).toISOString() : "never";
    const failures = j.state?.consecutiveFailures ?? 0;
    const layer = j.layer == null ? "" : `  layer=${layerLabel(j.layer)}`;
    sink.out(
      `${stripControlChars(j.name)}  agent=${stripControlChars(j.agent)}  interval=${j.intervalSeconds}s  last success=${last}  consecutive failures=${failures}${sweepColumn(j.sweep)}${layer}\n`,
    );
  }
  for (const d of disabled) {
    const disables = d.disables.length === 0 ? "nothing" : d.disables.map(layerLabel).join(", ");
    sink.out(
      `${stripControlChars(d.name)}  disabled (enabled = false, layer=${layerLabel(d.layer)})  disables ${disables}\n`,
    );
  }
  return FLEET_EXIT_CODES.ok;
}
