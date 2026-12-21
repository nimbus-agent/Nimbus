// `[deps]` (Phase 12 slice 8, ruling W5): `watch_threshold`, the risk score at or above which the deps-watch pass
// alerts on an open dependency-bot PR (default `DEPS_RISK_ALERT`, 0.6). A bad value or an unknown key reports through
// the section-fallback sink (`nimbus config explain` shows it) and falls back; never clamps, never throws.

import { DEPS_RISK_ALERT } from "../agents/_lib/deps-score.ts";
import {
  layeredConfigText,
  type SectionFallbackSink,
  sectionFallbackSink,
} from "./layered-config.ts";
import { isTableHeader, splitKeyValue, stripComment } from "./toml-primitives.ts";

export type NimbusDepsToml = { readonly watchThreshold: number };

export const DEPS_WATCH_THRESHOLD_MIN = 0;
export const DEPS_WATCH_THRESHOLD_MAX = 1;

export const DEFAULT_NIMBUS_DEPS_TOML: NimbusDepsToml = Object.freeze({
  watchThreshold: DEPS_RISK_ALERT,
});

/** A plain decimal number (`0`, `0.75`, `.5`, `1.0`); no exponent, no underscore, no string. */
const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

function watchThresholdOrDefault(raw: string, onFallback: SectionFallbackSink | undefined): number {
  const t = raw.trim();
  const n = DECIMAL_RE.test(t) ? Number(t) : Number.NaN;
  if (n >= DEPS_WATCH_THRESHOLD_MIN && n <= DEPS_WATCH_THRESHOLD_MAX) return n;
  onFallback?.(
    `[deps].watch_threshold must be a number ${String(DEPS_WATCH_THRESHOLD_MIN)}..${String(DEPS_WATCH_THRESHOLD_MAX)} (got: ${raw}); using ${String(DEFAULT_NIMBUS_DEPS_TOML.watchThreshold)}`,
  );
  return DEFAULT_NIMBUS_DEPS_TOML.watchThreshold;
}

/** Parse `[deps]`. `[deps.*]` sub-tables are ignored. */
export function parseNimbusDepsToml(
  source: string,
  onFallback?: SectionFallbackSink,
): NimbusDepsToml {
  let inDeps = false;
  let watchThreshold = DEFAULT_NIMBUS_DEPS_TOML.watchThreshold;
  for (const line of source.split(/\r?\n/)) {
    const trimmed = stripComment(line).trim();
    if (trimmed === "") continue;
    if (isTableHeader(trimmed)) {
      inDeps = trimmed === "[deps]";
      continue;
    }
    if (!inDeps) continue;
    const kv = splitKeyValue(trimmed);
    if (kv === undefined) continue;
    if (kv.key === "watch_threshold") {
      watchThreshold = watchThresholdOrDefault(kv.valRaw, onFallback);
    } else {
      onFallback?.(`[deps].${kv.key} is not a known key (known: watch_threshold); ignored`);
    }
  }
  return Object.freeze({ watchThreshold });
}

/** `[deps]` over the layered snapshot (packs, base, active profile). Read per use, never cached. */
export function loadNimbusDepsFromConfigDir(configDir: string): NimbusDepsToml {
  const raw = layeredConfigText(configDir);
  if (raw === null) return DEFAULT_NIMBUS_DEPS_TOML;
  return parseNimbusDepsToml(raw, sectionFallbackSink(configDir, "deps"));
}
