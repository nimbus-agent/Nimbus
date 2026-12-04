// `[flags]` (Phase 8 S2a): `stale_after_days`, how long a LaunchDarkly flag may go unchanged before
// the stale rule (`flags/stale-flags.ts`) may call it stale. A bad value or an unknown key reports
// through the section-fallback sink (`nimbus config explain` shows it) and falls back; never clamps,
// never throws.

import {
  layeredConfigText,
  type SectionFallbackSink,
  sectionFallbackSink,
} from "./layered-config.ts";
import { isTableHeader, parseIntDec, splitKeyValue, stripComment } from "./toml-primitives.ts";

export type NimbusFlagsToml = { readonly staleAfterDays: number };

export const FLAGS_STALE_AFTER_DAYS_MIN = 1;
export const FLAGS_STALE_AFTER_DAYS_MAX = 3650;

export const DEFAULT_NIMBUS_FLAGS_TOML: NimbusFlagsToml = Object.freeze({ staleAfterDays: 90 });

function staleAfterDaysOrDefault(raw: string, onFallback: SectionFallbackSink | undefined): number {
  const n = parseIntDec(raw);
  if (n !== undefined && n >= FLAGS_STALE_AFTER_DAYS_MIN && n <= FLAGS_STALE_AFTER_DAYS_MAX) {
    return n;
  }
  onFallback?.(
    `[flags].stale_after_days must be an integer ${String(FLAGS_STALE_AFTER_DAYS_MIN)}..${String(FLAGS_STALE_AFTER_DAYS_MAX)} (got: ${raw}); using ${String(DEFAULT_NIMBUS_FLAGS_TOML.staleAfterDays)}`,
  );
  return DEFAULT_NIMBUS_FLAGS_TOML.staleAfterDays;
}

/** Parse `[flags]`. `[flags.*]` sub-tables are ignored. */
export function parseNimbusFlagsToml(
  source: string,
  onFallback?: SectionFallbackSink,
): NimbusFlagsToml {
  let inFlags = false;
  let staleAfterDays = DEFAULT_NIMBUS_FLAGS_TOML.staleAfterDays;
  for (const line of source.split(/\r?\n/)) {
    const trimmed = stripComment(line).trim();
    if (trimmed === "") continue;
    if (isTableHeader(trimmed)) {
      inFlags = trimmed === "[flags]";
      continue;
    }
    if (!inFlags) continue;
    const kv = splitKeyValue(trimmed);
    if (kv === undefined) continue;
    if (kv.key === "stale_after_days") {
      staleAfterDays = staleAfterDaysOrDefault(kv.valRaw, onFallback);
    } else {
      onFallback?.(`[flags].${kv.key} is not a known key (known: stale_after_days); ignored`);
    }
  }
  return Object.freeze({ staleAfterDays });
}

/** `[flags]` over the layered snapshot (packs, base, active profile). Read per use, never cached. */
export function loadNimbusFlagsFromConfigDir(configDir: string): NimbusFlagsToml {
  const raw = layeredConfigText(configDir);
  if (raw === null) return DEFAULT_NIMBUS_FLAGS_TOML;
  return parseNimbusFlagsToml(raw, sectionFallbackSink(configDir, "flags"));
}
