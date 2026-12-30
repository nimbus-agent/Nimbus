import { DEFAULT_WEEK_START, WEEK_STARTS, type WeekStart } from "../util/calendar-week.ts";
import { forEachSectionEntry, loadTomlSectionFromConfig } from "./nimbus-toml/shared.ts";
import { parseString } from "./toml-primitives.ts";

/** `[time]`: how Nimbus reads the calendar. */
export interface NimbusTimeToml {
  /** The first day of "this week" and of the weekly cost figures. */
  weekStart: WeekStart;
}

export const DEFAULT_NIMBUS_TIME_TOML: NimbusTimeToml = { weekStart: DEFAULT_WEEK_START };

/** A value that is no first day throws: the default is used, and `nimbus config explain` names the problem. */
export function parseNimbusTimeToml(source: string): NimbusTimeToml {
  const out = { ...DEFAULT_NIMBUS_TIME_TOML };
  forEachSectionEntry(source, "[time]", (key, valRaw) => {
    if (key !== "week_start") return;
    const day = WEEK_STARTS.find((d) => d === parseString(valRaw)?.trim().toLowerCase());
    if (day === undefined) {
      throw new TypeError(`[time].week_start must be one of ${WEEK_STARTS.join(", ")}`);
    }
    out.weekStart = day;
  });
  return out;
}

export function loadNimbusTimeFromConfigDir(configDir: string): NimbusTimeToml {
  return loadTomlSectionFromConfig(
    configDir,
    "time",
    DEFAULT_NIMBUS_TIME_TOML,
    parseNimbusTimeToml,
  );
}

/** The first day of the week, read at each use; the default where there is no configuration to read. */
export function weekStartFor(configDir: string | undefined): WeekStart {
  return configDir === undefined
    ? DEFAULT_WEEK_START
    : loadNimbusTimeFromConfigDir(configDir).weekStart;
}
