import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { explainConfig } from "./config-explain.ts";
import { initLayeredConfig, resetLayeredConfigsForTests } from "./layered-config.ts";
import { parseNimbusConnectorsToml } from "./nimbus-toml-connectors.ts";
import {
  DEFAULT_NIMBUS_DISCORD_TOML,
  discordHistoryDepthDays,
  loadNimbusDiscordFromConfigDir,
  parseNimbusDiscordToml,
} from "./nimbus-toml-discord.ts";

const dirs: string[] = [];
afterEach(() => {
  resetLayeredConfigsForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function configDir(toml?: string): string {
  const d = mkdtempSync(join(tmpdir(), "nimbus-discord-toml-"));
  dirs.push(d);
  if (toml !== undefined) writeFileSync(join(d, "nimbus.toml"), toml);
  return d;
}

function parse(...lines: string[]): { days: number | "all"; reports: string[] } {
  const reports: string[] = [];
  const { historyDays } = parseNimbusDiscordToml(lines.join("\n"), (m) => void reports.push(m));
  return { days: historyDays, reports };
}

describe("[connectors.discord] history_days", () => {
  test("is 90 with no file, no table and no key", () => {
    expect(DEFAULT_NIMBUS_DISCORD_TOML.historyDays).toBe(90);
    expect(loadNimbusDiscordFromConfigDir(configDir()).historyDays).toBe(90);
    expect(parse("")).toEqual({ days: 90, reports: [] });
    expect(parse("[connectors.discord]", "other = 5")).toEqual({ days: 90, reports: [] });
    expect(parse("history_days = 5", "[connectors.slack]", "history_days = 6").days).toBe(90);
  });

  test.each([
    ["1", 1],
    ["365 # a year", 365],
    ["3650", 3650],
    ["1_000", 1000],
    ["+30", 30],
    ['"all"', "all" as const],
    ["'all'", "all" as const],
  ])("%s is read", (raw, days) => {
    expect(parse("[connectors.discord]", `history_days = ${raw}`)).toEqual({ days, reports: [] });
  });

  test.each([
    "0",
    "3651",
    "3_651",
    "1__0",
    "10_",
    "_10",
    "030",
    "90.5",
    "90days",
    "-5",
    "all",
    '"All"',
    '"30"',
    "true",
    '""',
  ])("%s is refused: 90, with a reason", (raw) => {
    const r = parse("[connectors.discord]", `history_days = ${raw}`);
    expect(r.days).toBe(90);
    expect(r.reports).toHaveLength(1);
    expect(r.reports[0]).toContain("[connectors.discord].history_days");
    expect(r.reports[0]).toContain(raw);
  });

  test("the last value counts, and only it is checked", () => {
    const table = "[connectors.discord]";
    expect(parse(table, "history_days = 0", table, "history_days = 30")).toEqual({
      days: 30,
      reports: [],
    });
    const bad = parse(table, "history_days = 30", table, "history_days = 0");
    expect([bad.days, bad.reports.length]).toEqual([90, 1]);
  });

  test("config explain shows the value, and why a refused one is not used", () => {
    const good = configDir("[connectors.discord]\nhistory_days = 30\n");
    const path = "connectors.discord.history_days";
    const shown = explainConfig(initLayeredConfig(good), path, () => undefined);
    expect(shown.sectionFallback).toBeUndefined();
    expect(JSON.stringify(shown)).toContain("30");
    const bad = configDir("[connectors.discord]\nhistory_days = 0\n");
    expect(explainConfig(initLayeredConfig(bad), path, () => undefined).sectionFallback).toContain(
      "history_days",
    );
  });

  test("the table is not a team-credential entry", () => {
    expect(parseNimbusConnectorsToml("[connectors.discord]\nhistory_days = 30\n").size).toBe(0);
  });

  test("the depth in days: 3650 for all", () => {
    expect(discordHistoryDepthDays(30)).toBe(30);
    expect(discordHistoryDepthDays("all")).toBe(3650);
  });
});
