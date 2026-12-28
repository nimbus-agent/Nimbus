import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_ANOMALY_CONFIG,
  loadNimbusAnomalyFromConfigDir,
  parseNimbusTomlAnomaly,
} from "./anomaly-toml.ts";

function parse(body: string) {
  const said: string[] = [];
  const config = parseNimbusTomlAnomaly(`[watcher.anomaly]\n${body}\n`, (m) => said.push(m));
  return { config, said };
}

describe("[watcher.anomaly]", () => {
  test("is off unless the section turns it on", () => {
    expect(parseNimbusTomlAnomaly("")).toEqual(DEFAULT_ANOMALY_CONFIG);
    expect(parseNimbusTomlAnomaly("[watcher]\nnotify = true\n").notify).toBe(false);
  });

  test("reads all three keys and ignores one it does not know", () => {
    const { config, said } = parse(
      "notify = true\nmin_interval_minutes = 30\nmin_score = 7\ncolour = 1",
    );
    expect(config).toEqual({ notify: true, minIntervalMinutes: 30, minScore: 7 });
    expect(said).toEqual([]);
  });

  test("a bad value is reported by name and defaulted", () => {
    const { config, said } = parse("notify = maybe\nmin_interval_minutes = 1\nmin_score = 21");
    expect(config).toEqual(DEFAULT_ANOMALY_CONFIG);
    expect(said).toEqual([
      "[watcher.anomaly].notify must be true or false (got: maybe); using false",
      "[watcher.anomaly].min_interval_minutes must be an integer 5..1440 (got: 1); using 60",
      "[watcher.anomaly].min_score must be an integer 3..20 (got: 21); using 3",
    ]);
  });

  test("loads from the config directory, and gives the defaults where there is no file", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-anomaly-toml-"));
    try {
      expect(loadNimbusAnomalyFromConfigDir(dir)).toEqual(DEFAULT_ANOMALY_CONFIG);
      writeFileSync(join(dir, "nimbus.toml"), "[watcher.anomaly]\nnotify = true\n");
      expect(loadNimbusAnomalyFromConfigDir(dir).notify).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
