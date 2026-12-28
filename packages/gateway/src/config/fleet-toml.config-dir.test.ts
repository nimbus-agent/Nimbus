import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FleetConfigError } from "./fleet-toml/schema.ts";
import { loadNimbusFleetFromConfigDir } from "./fleet-toml.ts";

describe("loadNimbusFleetFromConfigDir", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-fleet-dir-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("a config dir with no file loads the defaults and no jobs", () => {
    const load = loadNimbusFleetFromConfigDir(dir);
    expect(load.config.enabled).toBe(false);
    expect(load.jobs).toEqual([]);
  });

  test("a base file that cannot be read is refused, naming the file", () => {
    // A directory where the file should be: it exists, and reading it fails on every OS.
    mkdirSync(join(dir, "nimbus.toml"));
    expect(() => loadNimbusFleetFromConfigDir(dir)).toThrow(/could not read .*nimbus\.toml/);
  });

  test("remote use with no call budget is refused, not defaulted", () => {
    writeFileSync(join(dir, "nimbus.toml"), "[fleet]\nallow_remote = true\n");
    expect(() => loadNimbusFleetFromConfigDir(dir)).toThrow(FleetConfigError);
  });
});
