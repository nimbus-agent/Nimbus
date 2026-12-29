/**
 * Keeps `KNOWN_SWITCHES` (`@nimbus-dev/registry-format`) true by running the loaders: a setting is a
 * yes/no setting when `true` and `false` give results that differ in a boolean.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANY_KEY,
  KNOWN_SETTINGS,
  type KnownSetting,
  unknownSettings,
} from "@nimbus-dev/registry-format/known-settings";
import { KNOWN_SWITCHES } from "@nimbus-dev/registry-format/known-switches";
import { SECTION_LOADERS } from "./section-loaders.ts";

/** What a table needs beside the setting before its loader keeps the table at all. */
const NEEDED: Readonly<Record<string, string>> = {
  "filesystem.roots": 'path = "."',
  fleet: "remote_call_budget = 5",
  "llm.remote.*": 'model = "m"',
  "posture.target.*": 'accounts = ["123456789012"]',
};

/** Read on its own by `loadNimbusExtensionsRuntimeFromConfigDir`, so no section loader returns it. */
const READ_ELSEWHERE: readonly string[] = ["extensions: runtime"];

/** Turns `[notifications]` off whatever the file says; the test programs run with it. */
const OFF = "NIMBUS_NOTIFICATIONS";
const offBefore = process.env[OFF];
let dir = "";
const quiet = [spyOn(console, "error"), spyOn(console, "warn")];
beforeAll(() => {
  delete process.env[OFF];
  dir = mkdtempSync(join(tmpdir(), "nimbus-switches-"));
  for (const spy of quiet) spy.mockImplementation(() => {});
});
afterAll(() => {
  for (const spy of quiet) spy.mockRestore();
  if (offBefore !== undefined) process.env[OFF] = offBefore;
  rmSync(dir, { recursive: true, force: true });
});

function loaderOf(header: string): ((configDir: string) => unknown) | undefined {
  const ids = Object.keys(SECTION_LOADERS).filter(
    (id) => header === id || header.startsWith(`${id}.`),
  );
  const id = ids.sort((a, b) => b.length - a.length)[0];
  return id === undefined ? undefined : SECTION_LOADERS[id];
}

function loaded(entry: KnownSetting, line: string): unknown {
  const name = entry.header.replaceAll("*", '"12"');
  const header = entry.array ? `[[${name}]]` : `[${name}]`;
  writeFileSync(
    join(dir, "nimbus.toml"),
    [header, NEEDED[entry.header] ?? "", line, ""].join("\n"),
  );
  try {
    return loaderOf(entry.header)?.(dir);
  } catch {
    return undefined; // The loader refuses a boolean here, so it is no yes/no setting.
  }
}

function differsInABoolean(a: unknown, b: unknown): boolean {
  if (typeof a === "boolean" && typeof b === "boolean") return a !== b;
  if (a instanceof Map && b instanceof Map) return differsInABoolean([...a], [...b]);
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  const other = new Map(Object.entries(b));
  return Object.entries(a).some(([key, value]) => differsInABoolean(value, other.get(key)));
}

describe("the yes/no settings", () => {
  test("are the ones the loaders read as such, no more and no fewer", () => {
    const derived = KNOWN_SETTINGS.flatMap((entry) =>
      entry.keys === ANY_KEY
        ? []
        : entry.keys
            .filter((key) =>
              differsInABoolean(loaded(entry, `${key} = true`), loaded(entry, `${key} = false`)),
            )
            .map((key) => `${entry.header}: ${key}`),
    );
    const listed = Object.entries(KNOWN_SWITCHES).flatMap(([header, keys]) =>
      keys.map((key) => `${header}: ${key}`),
    );
    expect(listed.toSorted()).toEqual([...derived, ...READ_ELSEWHERE].toSorted());
  });

  test("each is a known setting, and true and false give no warning", () => {
    const text = (value: string): string =>
      Object.entries(KNOWN_SWITCHES)
        .map(([header, keys]) => {
          const array = KNOWN_SETTINGS.some((e) => e.header === header && e.array);
          const name = header.replaceAll("*", '"12"');
          const lines = keys.map((key) => `${key} = ${value}`);
          return [array ? `[[${name}]]` : `[${name}]`, ...lines].join("\n");
        })
        .join("\n");
    expect(unknownSettings(text("true"))).toEqual([]);
    expect(unknownSettings(text("false"))).toEqual([]);
    const count = Object.values(KNOWN_SWITCHES).flat().length;
    expect(unknownSettings(text('"yes"')).filter((u) => u.kind === "switch")).toHaveLength(count);
  });
});
