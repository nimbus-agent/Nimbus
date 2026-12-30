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
  type Name,
  namesAskedFor,
  READERS_OUTSIDE_CONFIG,
  settingsReaders,
} from "./testing/known-settings-sources.test-helpers.ts";

const SRC = resolve(import.meta.dir, "..");
const REPO = resolve(SRC, "..", "..", "..");

const words = (text: string): string[] => text.split(" ");

/** A type name, a runtime word or an environment variable: no setting in any reader. */
const NEVER_SETTINGS = words(
  "string number boolean object utf8 win32 true false NIMBUS_PROFILE NIMBUS_LAN_PORT " +
    "NIMBUS_UPDATER_URL NIMBUS_UPDATER_DISABLE NIMBUS_NOTIFICATIONS NIMBUS_TELEMETRY_ENABLED " +
    "NIMBUS_TELEMETRY_ENDPOINT NIMBUS_TELEMETRY_FLUSH_SECONDS",
);

const JOB = "a reserved key or a parameter of a fleet job (any key of [[fleet.job]] is one)";
const VALUE = "a value a setting can take, or a default in one";
const FIELD = "a field of a parsed result or of a nested table, or a parser's own tag";

/** Why each of these names is no setting of the tables its reader reads. */
const NOT_SETTINGS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "catalog/agent-visibility.ts": { [VALUE]: "all", [FIELD]: "pack base profile" },
  "config/active-profile.ts": { [FIELD]: "argument env marker" },
  "config/briefing-toml.ts": { [VALUE]: "calendar incidents reviews tickets mail chat main" },
  "config/clips-toml.ts": { [VALUE]: "public local" },
  "config/cost-azure-toml.ts": { [FIELD]: "account container path" },
  "config/cost-jenkins-toml.ts": { [VALUE]: "aws azure gcp", [FIELD]: "provider resource" },
  "config/cost-report-toml.ts": {
    [VALUE]: "product env service provider slack teams gmail outlook text markdown html team csv",
    [FIELD]: "channel list",
  },
  "config/cost-toml.ts": { [VALUE]: "dev test staging" },
  "config/filesystem-toml.ts": { [VALUE]: "node_modules dist target build" },
  "config/fleet-toml/fleet-section.ts": { [FIELD]: "retentionDays" },
  "config/fleet-toml/job-blocks.ts": {
    [JOB]:
      "paths symbols name agent interval_seconds enabled digest_min_delta sweep max_subjects path_prefix",
  },
  "config/fleet-toml/schema.ts": { [JOB]: "paths services terms" },
  "config/iac-aws-source.ts": {
    ["a host name the reader refuses"]: "localhost invalid",
    [VALUE]: "off",
    [FIELD]: "pack",
  },
  "config/iac-toml.ts": { [VALUE]: "history infracost" },
  "config/incident-toml.ts": { [VALUE]: "critical high medium low" },
  "config/incident-predict-toml.ts": { [VALUE]: "ci_success deploy sync item", [FIELD]: "expect" },
  "config/layered-merge.ts": { [FIELD]: "passthrough entry", [JOB]: "name" },
  "config/mcp-sink-toml.ts": { [VALUE]: "anywhere desktop" },
  "config/monday-toml.ts": { [FIELD]: "board root" },
  "config/nimbus-toml-connectors.ts": {
    [VALUE]: "snowflake tableau looker powerbi montecarlo bigeye personal team",
  },
  "config/nimbus-toml-discord.ts": { [VALUE]: "all" },
  "config/nimbus-toml-workday.ts": { [FIELD]: "report main" },
  "config/nimbus-toml/agents-persona.ts": {
    [VALUE]: "off local neutral terse formal casual verbose opinionated collective",
  },
  "config/nimbus-toml/audit-security-user.ts": { [VALUE]: "gitlab bitbucket" },
  "config/nimbus-toml/code-execution-computer-use.ts": { [VALUE]: "bun browser terminal screen" },
  "config/nimbus-toml/embedding.ts": {
    [VALUE]: "local openai hybrid",
    [FIELD]: "chunkTokens backfillBatchSize",
  },
  "config/nimbus-toml/llm.ts": { [VALUE]: "llama3.2" },
  "config/nimbus-toml/pagerduty-identity.ts": { [VALUE]: "device_code openid email profile" },
  "config/nimbus-toml/tool-generation.ts": { [VALUE]: "off local" },
  "config/notifications-toml.ts": { [VALUE]: "full title_only off" },
  "config/oncall-push-toml.ts": {
    [VALUE]: "jira sentry montecarlo bigeye prometheus grafana datadog cloudwatch",
  },
  "config/pack-settable.ts": { [FIELD]: "passthrough", [JOB]: "name" },
  "config/personalization-toml.ts": {
    [VALUE]: "neutral terse formal casual verbose default brief detailed",
  },
  "config/posture-toml.ts": { [VALUE]: "high medium low" },
  "config/preflight-risk-toml.ts": { [VALUE]: "sun mon tue wed thu fri sat elevated high" },
  "config/service-config-toml.ts": {
    [VALUE]: "statsig launchdarkly unleash split flagsmith gate dynamic_config",
  },
  "config/supply-chain-toml.ts": { [VALUE]: "deny allow" },
  "config/toml-section-writer.ts": { [FIELD]: "content w" },
  "config/vault-backend.ts": { [VALUE]: "passphrase", ["a file name"]: "nimbus.toml" },
  "sources/source-mapping.ts": { [FIELD]: "nimbus pack builtin layer base profile" },
};

/** Tables a reader reads without naming them: a caller passes the name, or it is put together. */
const UNNAMED_TABLES: Readonly<Record<string, readonly string[]>> = {
  "config/cost-azure-toml.ts": ["cost.azure"],
  "config/cost-report-toml.ts": ["cost.report", "cost.report.channel"],
  "config/nimbus-toml/shared.ts": ["glossary", "decisions"],
  "config/pack-settable.ts": ["fleet", "decisions"],
};

type Listed = { readonly table: string; readonly keys: readonly string[] };

const LISTED: readonly Listed[] = KNOWN_SETTINGS.map((entry) => ({
  table: entry.header.replace(/\.\*$/, ""),
  keys: entry.keys === ANY_KEY ? [] : entry.keys,
}));

function namesByFile(names: readonly Name[]): Map<string, Set<string>> {
  const files = new Map<string, Set<string>>();
  for (const { file, name } of names) {
    const own = files.get(file);
    if (own === undefined) files.set(file, new Set([name]));
    else own.add(name);
  }
  return files;
}

/** The listed tables a reader names, and those it is known to read without a name. */
function tablesOf(file: string, names: ReadonlySet<string>): Listed[] {
  const unnamed = UNNAMED_TABLES[file] ?? [];
  return LISTED.filter((l) => names.has(l.table) || unnamed.includes(l.table));
}

/** The names a reader asks for that are no key of ITS tables, and no table or beginning of one. */
function unlisted(names: readonly Name[]): Name[] {
  return [...namesByFile(names)].flatMap(([file, own]) => {
    const keys = new Set(tablesOf(file, own).flatMap((l) => l.keys));
    const isTable = (name: string): boolean =>
      LISTED.some((l) => l.table === name || l.table.startsWith(`${name}.`));
    return [...own]
      .filter((name) => !keys.has(name) && !isTable(name))
      .map((name) => ({ file, name }));
  });
}

const excusedIn = (file: string): string[] =>
  Object.values(NOT_SETTINGS[file] ?? {}).flatMap((names) => words(names));

function missing(names: readonly Name[]): string[] {
  return unlisted(names)
    .filter((n) => !NEVER_SETTINGS.includes(n.name) && !excusedIn(n.file).includes(n.name))
    .map((n) => `${n.file}: ${n.name}`);
}

const sourceOf = (file: string): string => readFileSync(join(SRC, file), "utf8");

describe("no key is missing from the list", () => {
  const asked = namesAskedFor();

  test("every name a reader asks for is a key of its tables, or excused with a reason", () => {
    expect(missing(asked)).toEqual([]);
  });

  test("a key of one table does not cover the same name in another table's reader", () => {
    const llm = "config/nimbus-toml/llm.ts";
    const added = { file: llm, name: "timeout_seconds" };
    expect(LISTED.some((l) => l.keys.includes(added.name))).toBe(true);
    expect(missing([...asked, added])).toEqual([`${llm}: timeout_seconds`]);
    // Nor does another reader's excuse.
    expect(missing([...asked, { file: llm, name: "gate" }])).toEqual([`${llm}: gate`]);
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
    const needed = unlisted(asked);
    const isNeeded = (file: string, name: string): boolean =>
      needed.some((n) => n.file === file && n.name === name);
    const stale = Object.keys(NOT_SETTINGS).flatMap((file) =>
      excusedIn(file)
        .filter((name) => !isNeeded(file, name) || NEVER_SETTINGS.includes(name))
        .map((name) => `${file}: ${name}`),
    );
    expect(stale).toEqual([]);
    expect(NEVER_SETTINGS.filter((name) => !needed.some((n) => n.name === name))).toEqual([]);
  });

  test("every listed key stands in a reader of its table", () => {
    const files = namesByFile(asked);
    const invented = LISTED.flatMap(({ table, keys }) => {
      const text = [...files]
        .filter(([file, own]) => tablesOf(file, own).some((l) => l.table === table))
        .map(([file]) => sourceOf(file))
        .join("\n");
      return keys
        .filter((key) => !new RegExp(`\\b${key}\\b`).test(text))
        .map((key) => `[${table}] ${key}`);
    });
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
      ["connectors/azure-devops-sync.ts", "takes the type of a loaded section"],
      ["connectors/azure-devops/fetch-one.ts", "takes the type of a loaded section"],
      ["connectors/lazy-mesh/slot.ts", "takes the type of a loaded section"],
      ["connectors/lazy-mesh/connector-spawns/azure-devops.ts", "takes the type of one"],
      ["connectors/guardduty-sync.ts", "takes the type of a loaded section"],
      ["connectors/securityhub-sync.ts", "takes the type of a loaded section"],
      ["connectors/_lib/aws-security-run.ts", "takes the type of a loaded section"],
      ["platform/assemble-sync-registrations.ts", "takes the type of a loaded section"],
      ["platform/assemble/aws-security-boot.ts", "hands on what the section loader reads"],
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
    const files = ["*.md", "docs/**/*.md", "packages/docs/src/**/*.{md,mdx}"].flatMap((pattern) => [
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
      return [header, ...keys.map((key) => `${key} = true`)].join("\n");
    }).join("\n");
    expect(unknownSettings(text)).toEqual([]);
  });

  test("every setting a pack may set is listed", () => {
    const text = [
      ...[...PACK_SETTABLE_KEYS, ...PACK_SETTABLE_LISTS].map(
        (s) => `[${s.section}]\n${s.key} = true`,
      ),
      ...PACK_SETTABLE_ARRAYS.map((s) => `[[${s.header}]]`),
    ].join("\n");
    expect(unknownSettings(text)).toEqual([]);
  });
});
