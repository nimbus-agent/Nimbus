/**
 * Keeps `KNOWN_SETTINGS` (`@nimbus-dev/registry-format`) true: what the readers, the section loaders,
 * the docs and the packs name must be on the list. Each name under NOT_SETTINGS is a value or an
 * internal word; a new setting that is not listed fails the first test.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ANY_KEY,
  formatUnknownSetting,
  KNOWN_SETTINGS,
  unknownSettings,
} from "@nimbus-dev/registry-format/known-settings";
import { PACK_SETTABLE_ARRAYS, PACK_SETTABLE_KEYS, PACK_SETTABLE_LISTS } from "./pack-settable.ts";
import { SECTION_LOADERS } from "./section-loaders.ts";
import {
  importClosure,
  namesAskedFor,
  READERS_OUTSIDE_CONFIG,
  settingsReaders,
} from "./testing/known-settings-sources.test-helpers.ts";

const SRC = resolve(import.meta.dir, "..");
const REPO = resolve(SRC, "..", "..", "..");

const words = (text: string): string[] => text.split(" ");

/** Why each of these names in a reader is no setting. */
const NOT_SETTINGS: readonly { readonly reason: string; readonly names: readonly string[] }[] = [
  {
    reason: "a type name, a parser's own tag or a runtime word",
    names: words(
      "string number boolean object utf8 argument env marker win32 passthrough entry w true false " +
        "nimbus.toml",
    ),
  },
  {
    reason: "an environment variable",
    names: words(
      "NIMBUS_PROFILE NIMBUS_LAN_PORT NIMBUS_UPDATER_URL NIMBUS_UPDATER_DISABLE " +
        "NIMBUS_NOTIFICATIONS NIMBUS_TELEMETRY_ENABLED NIMBUS_TELEMETRY_ENDPOINT " +
        "NIMBUS_TELEMETRY_FLUSH_SECONDS",
    ),
  },
  {
    reason: "a value a setting can take, or a default in one",
    names: words(
      "calendar incidents reviews tickets mail chat main public local container azure gcp " +
        "resource product slack teams gmail outlook text markdown html team list csv dev test " +
        "staging node_modules dist target build history infracost ci_success deploy sync item " +
        "anywhere desktop board root snowflake tableau looker powerbi montecarlo bigeye personal " +
        "neutral terse formal casual verbose opinionated collective gitlab bitbucket bun browser " +
        "terminal screen openai hybrid llama3.2 device_code openid email full title_only jira " +
        "sentry default brief detailed high medium low sun mon tue wed thu fri sat elevated " +
        "statsig launchdarkly unleash split flagsmith gate dynamic_config deny allow passphrase " +
        "off all",
    ),
  },
  {
    reason: "a field of a parsed result, not a key of the file",
    names: words(
      "retentionDays chunkTokens backfillBatchSize expect pack profile nimbus builtin layer",
    ),
  },
  {
    reason: "a parameter of a fleet job (any key of [[fleet.job]] is one)",
    names: words(
      "paths symbols services terms agent interval_seconds digest_min_delta sweep max_subjects " +
        "path_prefix",
    ),
  },
  { reason: "a host name the AWS source refuses", names: words("localhost invalid") },
];

/** Every key, table name and beginning of a table name on the list. */
function listedNames(): Set<string> {
  const names = new Set<string>();
  for (const entry of KNOWN_SETTINGS) {
    if (entry.keys !== ANY_KEY) for (const key of entry.keys) names.add(key);
    const parts = entry.header.replace(/\.\*$/, "").split(".");
    for (let i = 1; i <= parts.length; i += 1) names.add(parts.slice(0, i).join("."));
  }
  return names;
}

const excused = new Set(NOT_SETTINGS.flatMap((group) => group.names));
const sourceOf = (file: string): string => readFileSync(join(SRC, file), "utf8");

describe("no key is missing from the list", () => {
  const asked = namesAskedFor();

  test("every name a reader asks for is listed, or excused with a reason", () => {
    const listed = listedNames();
    const missing = asked
      .filter((n) => !listed.has(n.name) && !excused.has(n.name))
      .map((n) => `${n.file}: ${n.name}`);
    expect(missing).toEqual([]);
  });

  test("the walk finds keys of each shape, so it cannot pass by finding nothing", () => {
    const names = new Set(asked.map((n) => n.name));
    for (const name of words(
      "prefer_local history_days mePersonId visible briefing.deadlines monday.boards " +
        "cost.report.channel cost.aws connectors.snowflake aws_role_arn key_source",
    )) {
      expect(names).toContain(name);
    }
  });

  test("no excuse is left over", () => {
    const names = new Set(asked.map((n) => n.name));
    expect([...excused].filter((name) => !names.has(name))).toEqual([]);
  });

  test("every listed key stands in a reader", () => {
    const all = settingsReaders().map(sourceOf).join("\n");
    const invented = KNOWN_SETTINGS.flatMap((entry) =>
      entry.keys === ANY_KEY
        ? []
        : entry.keys
            .filter((key) => !new RegExp(`\\b${key}\\b`).test(all))
            .map((key) => `[${entry.header}] ${key}`),
    );
    expect(invented).toEqual([]);
  });

  test("no module reads settings without being walked", () => {
    const readers = new Set([...settingsReaders(), ...READERS_OUTSIDE_CONFIG]);
    const reading =
      /layeredConfigText\(|loadTomlSection\(|Bun\.TOML\.parse\(|from "[^"]*(?:toml-primitives|strict-section)\.ts"/;
    const others = new Map([
      ["config/config-explain.ts", "explains settings the loaders read"],
      ["config/pack-settable.ts", "the pack lists, checked below"],
      ["access/sync.ts", "takes the type of a loaded section"],
      ["packs/pack-install.ts", "parses one quoted value of a pack"],
      ["policy/policy-toml.ts", "reads the org policy file"],
      ["runbook/runbook-loader.ts", "reads runbook files"],
      ["supplychain/sync.ts", "takes the type of a loaded section"],
      ["sync/ci-run-capabilities.ts", "looks for repository names in the text"],
    ]);
    const unwalked = [...new Bun.Glob("**/*.ts").scanSync(SRC)]
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => !/\.test\.ts$|(?:^|\/)testing\/|test-helpers/.test(file))
      .filter((file) => reading.test(sourceOf(file)))
      .filter((file) => !readers.has(file) && !others.has(file));
    expect(unwalked).toEqual([]);
    expect(importClosure().length).toBeGreaterThan(settingsReaders().length);
  });
});

describe("no table is missing from the list", () => {
  test("every section loader's id is a table or the beginning of one", () => {
    const headers = KNOWN_SETTINGS.map((e) => e.header);
    const missing = Object.keys(SECTION_LOADERS).filter(
      (id) => !headers.some((h) => h === id || h.startsWith(`${id}.`)),
    );
    expect(missing).toEqual([]);
  });

  /** The toml examples of files that are not `nimbus.toml`. */
  const OTHER_FILES = [/^\[policy\./m, /^\[\[steps\]\]/m];

  function docsExamples(): { readonly at: string; readonly lines: readonly string[] }[] {
    const files = ["*.md", "docs/*.md", "packages/docs/src/**/*.{md,mdx}"].flatMap((pattern) => [
      ...new Bun.Glob(pattern).scanSync(REPO),
    ]);
    return files.flatMap((file) => {
      const lines = readFileSync(join(REPO, file), "utf8").split(/\r?\n/);
      const found: { at: string; lines: string[] }[] = [];
      let fence: string | undefined;
      for (const [i, line] of lines.entries()) {
        const trimmed = line.trim();
        if (fence === undefined) {
          fence = /^(`{3,}|~{3,})\s*toml\b/.exec(trimmed)?.[1];
          if (fence !== undefined) found.push({ at: `${file}:${String(i + 1)}`, lines: [] });
        } else if (trimmed.startsWith(fence)) fence = undefined;
        else found.at(-1)?.lines.push(trimmed);
      }
      return found;
    });
  }

  test("every setting in the docs' toml examples is known, commented ones too", () => {
    const examples = docsExamples().filter(
      (example) => !OTHER_FILES.some((other) => other.test(example.lines.join("\n"))),
    );
    expect(examples.length).toBeGreaterThan(30);
    const unknown = examples.flatMap(({ at, lines }) => {
      const uncommented = lines.map((l) => l.replace(/^#\s*(?=[A-Za-z_]+\s*=|\[)/, ""));
      return [lines, uncommented].flatMap((text) =>
        unknownSettings(text.join("\n")).map((u) => `${at}: ${formatUnknownSetting(u)}`),
      );
    });
    expect(unknown).toEqual([]);
  });
});

describe("the whole list", () => {
  test("a file with every listed setting gives no warning", () => {
    const sample = { rest: "a.b", quoted: '"a.b"', digits: '"12"' };
    const text = KNOWN_SETTINGS.map((entry) => {
      const name =
        entry.match === undefined
          ? entry.header
          : entry.header.replaceAll("*", sample[entry.match]);
      const header = entry.array ? `[[${name}]]` : `[${name}]`;
      const keys = entry.keys === ANY_KEY ? ["my_own"] : entry.keys;
      return [header, ...keys.map((key) => `${key} = "x"`)].join("\n");
    }).join("\n");
    expect(unknownSettings(text)).toEqual([]);
  });

  test("every setting a pack may set is listed", () => {
    const text = [
      ...[...PACK_SETTABLE_KEYS, ...PACK_SETTABLE_LISTS].map((s) => `[${s.section}]\n${s.key} = 1`),
      ...PACK_SETTABLE_ARRAYS.map((s) => `[[${s.header}]]`),
    ].join("\n");
    expect(unknownSettings(text)).toEqual([]);
  });
});
