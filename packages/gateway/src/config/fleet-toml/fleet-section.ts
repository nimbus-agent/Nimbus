/** The flat `[fleet]` section: one key at a time, over the defaults. */

import {
  isTableHeader,
  parseBool,
  parseIntDec,
  splitKeyValue,
  stripComment,
} from "../toml-primitives.ts";
import { DEFAULT_FLEET_CONFIG, FleetConfigError, type NimbusFleetToml } from "./schema.ts";

/** `since_ms` → `sinceMs`. Flat keys only: the parser has no inline-table support. */
export function camel(key: string): string {
  return key.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
}

/**
 * Apply one `[fleet]` key to the accumulating config. A malformed value is IGNORED here and falls
 * through to `DEFAULT_FLEET_CONFIG` at the call site — with one exception, `retention_days`, which
 * throws rather than defaulting. An unrecognised key is ignored.
 */
function applyFleetKey(out: Record<string, boolean | number>, key: string, valRaw: string): void {
  switch (key) {
    case "enabled":
    case "allow_remote":
    case "require_ac_power": {
      const b = parseBool(valRaw);
      if (b !== undefined) out[camel(key)] = b;
      return;
    }
    case "remote_call_budget":
    case "min_idle_seconds": {
      // Zero is MEANINGFUL for both and must stay expressible: `remote_call_budget = 0` is what
      // `allow_remote = false` implies and is what DEFAULT_FLEET_CONFIG ships, and
      // `min_idle_seconds = 0` reads as "no idle requirement". Only `retention_days` below
      // raises the bound.
      const n = parseIntDec(valRaw);
      if (n !== undefined && n >= 0) out[camel(key)] = n;
      return;
    }
    case "retention_days": {
      // Refused below 1 rather than defaulted. `fleet-store.ts`'s `pruneRuns` deletes rows with
      // `started_at <= cutoff`, so at retention 0 the prune a run performs on completion removes
      // that same run — `runOnce` then returns a runId naming no row, and the durable record the
      // rest of this subsystem is built to keep honest is gone the moment it is written. There is
      // no safe reading of 0, so it is a config error rather than a silent fallback to 14.
      //
      // A MALFORMED value still falls through to the default, as the keys above do: writing a
      // number we can read and refuse is a different act from writing nonsense.
      const n = parseIntDec(valRaw);
      if (n === undefined) return;
      if (n < 1) {
        throw new FleetConfigError(
          `[fleet] retention_days must be >= 1 (got ${String(n)}); a zero or negative ` +
            `retention makes a run prune its own record on completion`,
        );
      }
      out["retentionDays"] = n;
      return;
    }
    default:
      return;
  }
}

export function parseNimbusTomlFleet(source: string): NimbusFleetToml {
  const out: Record<string, boolean | number> = {};
  let inSection = false;
  for (const line of source.split(/\r?\n/)) {
    const trimmed = stripComment(line).trim();
    if (trimmed === "") continue;
    if (isTableHeader(trimmed)) {
      inSection = trimmed === "[fleet]";
      continue;
    }
    if (!inSection) continue;
    const kv = splitKeyValue(trimmed);
    if (kv === undefined) continue;
    applyFleetKey(out, kv.key, kv.valRaw);
  }

  const config: NimbusFleetToml = { ...DEFAULT_FLEET_CONFIG, ...out };
  // Refused rather than silently corrected: `allow_remote` with no budget reads as permission, and
  // shipping it as an unbounded or zero-call grant are both wrong answers to a question the owner
  // clearly meant to answer.
  if (config.allowRemote && config.remoteCallBudget <= 0) {
    throw new FleetConfigError(
      "[fleet] allow_remote = true requires remote_call_budget > 0 (an unbounded overnight " +
        "remote grant must not be expressible)",
    );
  }
  return config;
}
