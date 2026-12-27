// `[connectors.discord] history_days`: how far back the Discord sync reads. Read at gateway start.

import {
  assertLayersReadable,
  layeredConfigText,
  type SectionFallbackSink,
  sectionFallbackSink,
} from "./layered-config.ts";
import { isTableHeader, splitKeyValue, stripComment } from "./toml-primitives.ts";

export type DiscordHistoryDays = number | "all";

export interface NimbusDiscordToml {
  readonly historyDays: DiscordHistoryDays;
}

export const DISCORD_HISTORY_DAYS_MAX = 3650;
export const DEFAULT_NIMBUS_DISCORD_TOML: NimbusDiscordToml = { historyDays: 90 };

/** The setting as a number of days, for the depth a connector reports: "all" is the maximum. */
export function discordHistoryDepthDays(days: DiscordHistoryDays): number {
  return days === "all" ? DISCORD_HISTORY_DAYS_MAX : days;
}

function historyDaysFrom(raw: string): DiscordHistoryDays | undefined {
  if (raw === '"all"' || raw === "'all'") return "all";
  // TOML also allows a leading "+" and single underscores between digits.
  if (!/^\+?[1-9](?:_?\d){0,3}$/.test(raw)) return undefined;
  const days = Number(raw.replaceAll("_", ""));
  return days <= DISCORD_HISTORY_DAYS_MAX ? days : undefined;
}

/** The last value across the layers is the one in effect, so it is the only one checked. */
export function parseNimbusDiscordToml(
  source: string,
  onFallback?: SectionFallbackSink,
): NimbusDiscordToml {
  let raw: string | undefined;
  let inSection = false;
  for (const line of source.split(/\r?\n/)) {
    const trimmed = stripComment(line).trim();
    if (isTableHeader(trimmed)) {
      inSection = trimmed === "[connectors.discord]";
      continue;
    }
    const kv = inSection ? splitKeyValue(trimmed) : undefined;
    if (kv?.key === "history_days") raw = kv.valRaw.trim();
  }
  if (raw === undefined) return DEFAULT_NIMBUS_DISCORD_TOML;
  const historyDays = historyDaysFrom(raw);
  if (historyDays !== undefined) return { historyDays };
  const fallback = DEFAULT_NIMBUS_DISCORD_TOML.historyDays;
  onFallback?.(
    `[connectors.discord].history_days must be an integer 1..${String(DISCORD_HISTORY_DAYS_MAX)} or "all" (got: ${raw}); using ${String(fallback)}`,
  );
  return DEFAULT_NIMBUS_DISCORD_TOML;
}

export function loadNimbusDiscordFromConfigDir(configDir: string): NimbusDiscordToml {
  assertLayersReadable(configDir);
  const text = layeredConfigText(configDir);
  if (text === null) return DEFAULT_NIMBUS_DISCORD_TOML;
  return parseNimbusDiscordToml(text, sectionFallbackSink(configDir, "connectors.discord"));
}
