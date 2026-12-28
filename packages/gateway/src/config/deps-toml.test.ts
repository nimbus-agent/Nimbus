import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEPS_RISK_ALERT } from "../agents/_lib/deps-score.ts";
import {
  DEFAULT_NIMBUS_DEPS_TOML,
  loadNimbusDepsFromConfigDir,
  parseNimbusDepsToml,
} from "./deps-toml.ts";
import { initLayeredConfig, resetLayeredConfigsForTests } from "./layered-config.ts";
import { SECTION_LOADERS } from "./section-loaders.ts";

const dirs: string[] = [];
afterEach(() => {
  resetLayeredConfigsForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "nimbus-deps-toml-"));
  dirs.push(d);
  return d;
}

function parse(raw: string): { threshold: number; reports: string[] } {
  const reports: string[] = [];
  const threshold = parseNimbusDepsToml(raw, (m) => reports.push(m)).watchThreshold;
  return { threshold, reports };
}

describe("[deps] watch_threshold (W5)", () => {
  test("absent, the threshold is DEPS_RISK_ALERT", () => {
    expect(DEFAULT_NIMBUS_DEPS_TOML.watchThreshold).toBe(DEPS_RISK_ALERT);
    expect(parse("")).toEqual({ threshold: 0.6, reports: [] });
    expect(parseNimbusDepsToml("[deps]\nwatch_threshold = 0.3\n").watchThreshold).toBe(0.3);
  });

  test("a number in [0, 1] is used as written", () => {
    for (const [raw, n] of [
      ["0", 0],
      ["1", 1],
      ["0.75", 0.75],
      [".5", 0.5],
      ["1.0", 1],
      ["+0.2", 0.2],
    ] as const) {
      expect(parse(`[deps]\nwatch_threshold = ${raw} # note\n`), raw).toEqual({
        threshold: n,
        reports: [],
      });
    }
  });

  test("out of range or not a number falls back to the default and is reported once, never clamped", () => {
    for (const raw of ["1.5", "-0.1", "2", '"0.7"', "true", "1e-1", "0x1", "nan", "", "0.5.1"]) {
      const { threshold, reports } = parse(`[deps]\nwatch_threshold = ${raw}\n`);
      expect(threshold, raw).toBe(0.6);
      expect(reports, raw).toHaveLength(1);
      expect(reports[0]).toContain("[deps].watch_threshold");
    }
  });

  test("an unknown key is reported, not thrown; other sections and sub-tables are ignored", () => {
    const { threshold, reports } = parse("[deps]\nthreshold = 0.1\n");
    expect(threshold).toBe(0.6);
    expect(reports[0]).toContain("[deps].threshold is not a known key");
    expect(
      parse(
        "[security]\nwatch_threshold = 0.1\n[deps.x]\nwatch_threshold = 0.1\n[deps]\nnot a pair\n",
      ),
    ).toEqual({ threshold: 0.6, reports: [] });
  });

  test("the layered loader reads the config dir; an absent file is the default", () => {
    const d = tmp();
    expect(loadNimbusDepsFromConfigDir(d)).toEqual(DEFAULT_NIMBUS_DEPS_TOML);
    writeFileSync(join(d, "nimbus.toml"), "[deps]\nwatch_threshold = 0.9\n");
    resetLayeredConfigsForTests();
    initLayeredConfig(d);
    expect(loadNimbusDepsFromConfigDir(d).watchThreshold).toBe(0.9);
  });

  test("the section is registered for config explain", () => {
    expect(SECTION_LOADERS["deps"]?.(tmp())).toEqual(DEFAULT_NIMBUS_DEPS_TOML);
  });
});
