import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import {
  formatUnknownSetting,
  unknownSetting,
  unreadSwitch,
} from "@nimbus-dev/registry-format/known-settings";

import type { IPCClient } from "../ipc-client/index.ts";
import { cliWriteTargetPath } from "../lib/active-profile.ts";
import { ENV_REFERENCE_URL } from "../lib/docs-links.ts";
import type { TomlKeySource } from "../lib/nimbus-toml-config.ts";
import {
  formatTomlValue,
  getTomlValueFromFile,
  listTomlKeysWithEnv,
  setTomlValueInFile,
  splitFlatDottedKey,
} from "../lib/nimbus-toml-config.ts";
import { GatewayNotRunningError, withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { requireProfilePaths } from "../paths.ts";

function printConfigHelp(): void {
  console.log(`nimbus config — local TOML + Gateway validation

Usage:
  nimbus config validate   (requires Gateway — checks nimbus.toml in config dir)
  nimbus config list [--json]   Print the file, and which of the keys an environment variable can override are set (file or env)
  nimbus config get <section.key>   (e.g. telemetry.enabled) — env overrides file
  nimbus config set <section.key> <value>   Writes the ACTIVE profile file (nimbus.<name>.toml), else nimbus.toml;
                           says so when no setting has that name
  nimbus config edit       Open the active profile file in $EDITOR (default: notepad on Windows, vi elsewhere)
  nimbus config get --effective <path>   Effective value + source across pack/base/profile/env (needs Gateway)
  nimbus config list --effective [--json]   Every effective value with its source (needs Gateway)
  nimbus config explain <path> [--json]   Where a value comes from, what it shadows (needs Gateway)
`);
}

export async function runConfigValidate(client: IPCClient): Promise<void> {
  const r = await client.call<{ ok: boolean; errors: string[]; warnings: string[] }>(
    "config.validate",
    {},
  );
  if (r.warnings.length > 0) {
    for (const w of r.warnings) {
      console.log(`warning: ${w}`);
    }
  }
  if (r.errors.length > 0) {
    for (const e of r.errors) {
      console.log(`error: ${e}`);
    }
  }
  process.exitCode = r.ok ? 0 : 1;
}

function printAdditionalEnvOverrideLegend(): void {
  console.log("");
  console.log(
    "Other NIMBUS_* overrides read by the Gateway (not shown as TOML rows unless also listed above):",
  );
  console.log(
    "  NIMBUS_PROFILE, NIMBUS_HTTP_PORT, NIMBUS_METRICS_PORT, NIMBUS_LOG_LEVEL, NIMBUS_EMBEDDINGS,",
  );
  console.log("  NIMBUS_EMBEDDING_MODEL_DIR, NIMBUS_ASK_MAX_STEPS, …");
  console.log(`  (the full list: ${ENV_REFERENCE_URL})`);
}

/**
 * The `nimbus config list --json` document: the resolved config path, whether the file exists, the
 * known keys with their winning source, and the raw file body (`null` when the file is missing).
 * The prose env-override legend the human view prints is static documentation, not data, so it has
 * no JSON counterpart.
 */
export type ConfigListJson = {
  path: string;
  exists: boolean;
  keys: Array<{ key: string; value: string; source: TomlKeySource; envVar: string | null }>;
  raw: string | null;
};

export function runConfigList(tomlPath: string, opts: { json?: boolean } = {}): void {
  const exists = existsSync(tomlPath);
  if (opts.json === true) {
    const payload: ConfigListJson = {
      path: tomlPath,
      exists,
      keys: listTomlKeysWithEnv(tomlPath).map((r) => ({
        key: r.key,
        value: r.value,
        source: r.source,
        envVar: r.envVar ?? null,
      })),
      raw: exists ? readFileSync(tomlPath, "utf8") : null,
    };
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  console.log(tomlPath);
  const rows = listTomlKeysWithEnv(tomlPath);
  if (rows.length > 0) {
    console.log("");
    console.log("Key\tSource\tValue");
    for (const r of rows) {
      const src = r.source === "env" ? `env (${r.envVar ?? ""})` : "file";
      console.log(`${r.key}\t${src}\t${r.value}`);
    }
  } else {
    console.log("");
    console.log(
      "None of the keys an environment variable can override is set, in the file or in the environment.",
    );
  }
  printAdditionalEnvOverrideLegend();
  if (!exists) {
    console.log("");
    console.log("(file missing)");
    return;
  }
  console.log("");
  console.log(readFileSync(tomlPath, "utf8"));
}

/**
 * Refuse a dotted key that names a NESTED table, naming the command that does work.
 *
 * `nimbus config` addresses a flat `section.key`; a two-dot key used to be split on the first dot
 * and written under the wrong table, where the parser never read it — succeeding loudly and doing
 * nothing (#1382). The lib-level guard in `splitFlatDottedKey` is what makes that fail-closed; this
 * adds the part a user needs, which is where to go instead.
 *
 * `llm.tasks.<task>` gets the specific answer because it is the shape that made the bug reachable
 * and it HAS a dedicated command. Anything else gets the generic answer — inventing a command for
 * a key that has none would trade a silent no-op for a confident wrong instruction.
 */
function refuseNestedKey(dotted: string, value?: string): never {
  const segments = dotted.split(".");
  const base =
    `\`${dotted}\` addresses a nested table, which \`nimbus config\` cannot express — ` +
    "it handles a flat `section.key` only.";
  if (segments.length === 3 && segments[0] === "llm" && segments[1] === "tasks") {
    throw new Error(
      `${base}\nUse: nimbus llm use ${segments[2]} ${value ?? "<routeId>"}` +
        "\nOr edit the [llm.tasks] table in nimbus.toml directly.",
    );
  }
  throw new Error(`${base}\nEdit the table in nimbus.toml directly.`);
}

/** True when the key names a nested table (two or more dots), e.g. `llm.tasks.classification`. */
function isNestedTableKey(key: string): boolean {
  return key.split(".").length > 2;
}

export function runConfigGet(tomlPath: string, key: string): void {
  if (key === "" || !key.includes(".")) {
    throw new Error("Usage: nimbus config get <section.key>  (e.g. telemetry.enabled)");
  }
  if (isNestedTableKey(key)) refuseNestedKey(key);
  const fromEnv = listTomlKeysWithEnv(tomlPath).find((e) => e.key === key && e.source === "env");
  const fromFile = getTomlValueFromFile(tomlPath, key);
  if (fromEnv !== undefined) {
    console.log(fromEnv.value);
    console.log(`(from env ${fromEnv.envVar ?? ""})`);
    return;
  }
  if (fromFile !== undefined) {
    console.log(fromFile);
    return;
  }
  console.log("(not set)");
}

export function runConfigSet(tomlPath: string, key: string, val: string): void {
  if (key === "" || !key.includes(".") || val === "") {
    throw new Error("Usage: nimbus config set <section.key> <value>");
  }
  if (isNestedTableKey(key)) refuseNestedKey(key, val);
  const { section, key: name } = splitFlatDottedKey(key);
  // Its reader would pass over anything else and keep the default, and nobody would hear of it.
  if (unreadSwitch(section, name, formatTomlValue(val)) !== undefined) {
    throw new Error(`${key} takes true or false. Nothing was written.`);
  }
  setTomlValueInFile(tomlPath, key, val);
  console.log(`Updated ${key} in ${tomlPath}`);
  console.log("Restart the Gateway to apply. Env vars still override file values when set.");
  // Advice only, from this program's own list: the key stays written and the exit code stays 0.
  const unknown = unknownSetting(section, name);
  if (unknown !== undefined) console.error(`Written, but ${formatUnknownSetting(unknown)}`);
}

export type SpawnFn = (
  cmd: string,
  args: string[],
  opts: { stdio: "inherit"; shell: boolean },
) => EventEmitter;

/**
 * `platform` picks the per-OS behaviour — the fallback editor and whether it runs through a shell —
 * and is a parameter so a test can check both sides on any host. Production callers pass nothing.
 */
export async function runConfigEdit(
  tomlPath: string,
  spawnFn?: SpawnFn,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const editor = process.env["EDITOR"]?.trim() || (platform === "win32" ? "notepad" : "vi");
  const factory: SpawnFn =
    spawnFn ?? ((cmd, a, opts): EventEmitter => spawn(cmd, a, opts) as unknown as EventEmitter);
  await new Promise<void>((resolve, reject) => {
    const child = factory(editor, [tomlPath], {
      stdio: "inherit",
      shell: platform === "win32",
    });
    child.on("error", (err: Error) => {
      reject(err);
    });
    child.on("close", (code: number | null) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${editor} exited with code ${String(code)}`));
      }
    });
  });
}

/**
 * `spawnFn` is handed to `runConfigEdit` and nothing else — the test seam that lets the `edit` route
 * be dispatched without launching a real editor. Production callers pass nothing.
 */
/** Test seam for the Gateway-backed subcommands; production callers pass nothing. */
export type ConfigDeps = {
  withIpc?: typeof withGatewayIpc;
  /** Environment read for the active profile (`NIMBUS_PROFILE`); defaults to `process.env`. */
  env?: (k: string) => string | undefined;
};

type ExplainLayerRef = { kind: string; id: string; path: string };
type ExplainSource = { kind: "layer"; layer: ExplainLayerRef } | { kind: "env"; envVar: string };
type ExplainEntry = {
  path: string;
  value: string;
  source: ExplainSource;
  shadowed: { source: ExplainSource; value: string }[];
};
/** Local copy of the gateway's `config.explain` result (the CLI cannot import the gateway). */
export type ExplainResult = {
  runningProfile: string;
  /** "argument" | "env" | "marker" | "default"; absent from an older gateway. */
  runningProfileSource?: string;
  markerProfile: string;
  layers: { layer: ExplainLayerRef; exists: boolean; readError?: string }[];
  entries: ExplainEntry[];
  blocks?: { header: string; layer: ExplainLayerRef; entries: ExplainEntry[] }[];
  policyMayRestrict: boolean;
  sectionFallback?: string;
  notes: string[];
};

export const EFFECTIVE_NEEDS_GATEWAY =
  "the effective view needs a running gateway — start it with `nimbus start`";

function describeSource(src: ExplainSource): string {
  if (src.kind === "env") return `env ${src.envVar}`;
  const { kind, id, path } = src.layer;
  return kind === "base" || kind === "team" ? `${kind} (${path})` : `${kind} ${id} (${path})`;
}

function printEntry(e: ExplainEntry): void {
  console.log(`${e.path} = ${e.value}`);
  console.log(`  from ${describeSource(e.source)}`);
  for (const sh of e.shadowed) {
    console.log(`  shadows ${sh.value} from ${describeSource(sh.source)}`);
  }
}

export function printExplain(r: ExplainResult, opts: { path?: string; json?: boolean }): void {
  if (opts.json === true) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  if (r.entries.length === 0 && opts.path !== undefined && (r.blocks ?? []).length === 0) {
    console.log(`${opts.path}: (not set)`);
  }
  for (const e of r.entries) printEntry(e);
  for (const b of r.blocks ?? []) {
    console.log(`${b.header} from ${describeSource({ kind: "layer", layer: b.layer })}`);
    for (const e of b.entries) printEntry(e);
  }
  if (r.policyMayRestrict) console.log("org policy may further restrict this");
  if (r.sectionFallback !== undefined) console.log(r.sectionFallback);
  for (const n of r.notes) console.log(n);
}

async function runConfigExplainVia(
  withIpc: typeof withGatewayIpc,
  path: string | undefined,
  json: boolean,
): Promise<void> {
  try {
    const r = await withIpc((c) =>
      c.call<ExplainResult>("config.explain", path === undefined ? {} : { path }),
    );
    printExplain(r, { ...(path === undefined ? {} : { path }), json });
  } catch (e) {
    if (e instanceof GatewayNotRunningError) {
      // With --json, stdout is a machine contract: keep the human message off it.
      if (json) console.error(EFFECTIVE_NEEDS_GATEWAY);
      else console.log(EFFECTIVE_NEEDS_GATEWAY);
      process.exitCode = 1;
      return;
    }
    throw e;
  }
}

export async function runConfig(
  args: string[],
  spawnFn?: SpawnFn,
  deps: ConfigDeps = {},
): Promise<void> {
  const sub = args[0];
  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    printConfigHelp();
    return;
  }

  const withIpc = deps.withIpc ?? withGatewayIpc;
  const effective = args.includes("--effective");
  const json = args.includes("--json");
  const firstPositional = args.slice(1).find((a) => !a.startsWith("--"));

  if (sub === "explain") {
    const path = firstPositional?.trim() ?? "";
    if (path === "") throw new Error("Usage: nimbus config explain <path> [--json]");
    await runConfigExplainVia(withIpc, path, json);
    return;
  }
  if (effective && sub === "get") {
    const path = firstPositional?.trim() ?? "";
    if (path === "") throw new Error("Usage: nimbus config get --effective <path>");
    await runConfigExplainVia(withIpc, path, json);
    return;
  }
  if (effective && sub === "list") {
    await runConfigExplainVia(withIpc, undefined, json);
    return;
  }

  // Above the write-target resolution: validate reads nothing locally, so a malformed profile
  // name must not stop it reaching the gateway (which reports the problem itself).
  if (sub === "validate") {
    await withIpc((c) => runConfigValidate(c));
    return;
  }

  const tomlPath = cliWriteTargetPath(requireProfilePaths(deps.env));

  if (sub === "list") {
    runConfigList(tomlPath, { json });
    return;
  }

  if (sub === "edit") {
    await runConfigEdit(tomlPath, spawnFn);
    return;
  }

  if (sub === "get") {
    const key = args[1]?.trim() ?? "";
    runConfigGet(tomlPath, key);
    return;
  }

  if (sub === "set") {
    const key = args[1]?.trim() ?? "";
    const val = args[2]?.trim() ?? "";
    runConfigSet(tomlPath, key, val);
    return;
  }

  throw new Error(`Unknown config subcommand: ${sub}`);
}
