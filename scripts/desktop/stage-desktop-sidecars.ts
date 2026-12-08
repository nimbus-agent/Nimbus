#!/usr/bin/env bun
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  HEADLESS_PACKAGE,
  LINUX_PACKAGE_VERSION_PATTERN,
  linuxPackagingFiles,
} from "./linux-packaging.ts";

/**
 * Stage the gateway, the CLI and their sidecars into `packages/ui/src-tauri/binaries/`, where the
 * Tauri config files (`tauri.conf.json` + `tauri.<os>.conf.json`) declare them as `externalBin`,
 * `resources` and (macOS) `frameworks`.
 *
 * Layout, per Tauri's sidecar naming rule (`<name>-<target-triple><ext>` for an `externalBin`):
 *   - `nimbus-gateway-<triple><ext>`, `nimbus-<triple><ext>`;
 *   - on Windows and Linux `nimbus-sandbox-helper-<triple><ext>` (macOS has no helper);
 *   - `vec0.dll|.dylib|.so` and, on macOS, `libsqlite3.dylib`, under their own names: the gateway
 *     resolves them through `platform/sidecar-dirs.ts` (beside the exe on Windows/Linux, and
 *     `../Frameworks` inside a macOS `.app`);
 *   - `nimbus-channel`, holding `desktop` with no newline — the install-channel marker;
 *   - on Linux, `linux/`: the generated package scripts, CLI wrappers, per-format channel markers
 *     and the `tauri build --config` overlay (`linux-packaging.ts`), which embed the version
 *     `tauri.conf.json` names. `tauri.linux.conf.json` declares all but the overlay.
 *
 * The planner is pure; `main` executes the plan. `--verify` is the single source of the
 * "staged layout is incomplete" message (CI's staging check and a fresh checkout's contributor
 * both read it). `--dev` builds everything for the host first.
 */

export interface StageInputs {
  platform: NodeJS.Platform;
  targetTriple: string;
  gatewayPath: string;
  cliPath: string;
  sidecarDir: string;
}

export interface StagePlan {
  copies: ReadonlyArray<{ from: string; to: string }>;
  marker: { path: string; content: "desktop" };
  generated: ReadonlyArray<{ path: string; content: string; mode: number }>;
}

export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const DEFAULT_OUT_DIR = join(REPO_ROOT, "packages", "ui", "src-tauri", "binaries");
export const STAGE_HINT = "run `bun run desktop:stage -- --dev` from the repo root";
export const CHANNEL_MARKER = "nimbus-channel";
/** Under `outDir`: the generated Linux package scripts, wrappers, markers and overlay. */
export const LINUX_PACKAGING_DIR = "linux";

export function exeExt(platform: NodeJS.Platform): string {
  return platform === "win32" ? ".exe" : "";
}

export function vec0Name(platform: NodeJS.Platform): string {
  if (platform === "win32") return "vec0.dll";
  if (platform === "darwin") return "vec0.dylib";
  return "vec0.so";
}

function hasSandboxHelper(platform: NodeJS.Platform): boolean {
  return platform !== "darwin";
}

/** The `externalBin` stems — the staged executables, which need the POSIX execute bit. */
export function externalBinStems(platform: NodeJS.Platform): string[] {
  const stems = ["nimbus-gateway", "nimbus"];
  if (hasSandboxHelper(platform)) stems.push("nimbus-sandbox-helper");
  return stems;
}

function externalBinName(
  stem: string,
  inputs: { platform: NodeJS.Platform; targetTriple: string },
): string {
  return `${stem}-${inputs.targetTriple}${exeExt(inputs.platform)}`;
}

/** Every planned copy, and whether its destination is an `externalBin` executable. */
function plannedCopies(
  inputs: StageInputs,
  outDir: string,
): Array<{ from: string; to: string; executable: boolean }> {
  const { platform, sidecarDir } = inputs;
  const ext = exeExt(platform);
  const bin = (stem: string): string => join(outDir, externalBinName(stem, inputs));
  const copies = [
    { from: inputs.gatewayPath, to: bin("nimbus-gateway"), executable: true },
    { from: inputs.cliPath, to: bin("nimbus"), executable: true },
  ];
  if (hasSandboxHelper(platform)) {
    copies.push({
      from: join(sidecarDir, `nimbus-sandbox-helper${ext}`),
      to: bin("nimbus-sandbox-helper"),
      executable: true,
    });
  }
  const vec0 = vec0Name(platform);
  copies.push({ from: join(sidecarDir, vec0), to: join(outDir, vec0), executable: false });
  if (platform === "darwin") {
    copies.push({
      from: join(sidecarDir, "libsqlite3.dylib"),
      to: join(outDir, "libsqlite3.dylib"),
      executable: false,
    });
  }
  return copies;
}

export const DESKTOP_CONF_PATH = join(REPO_ROOT, "packages", "ui", "src-tauri", "tauri.conf.json");

/** The desktop version V: `tauri.conf.json` `.version`, validated as the Linux packages need it. */
export function readDesktopVersion(confPath: string = DESKTOP_CONF_PATH): string {
  let version: unknown;
  try {
    const conf: unknown = JSON.parse(readFileSync(confPath, "utf8"));
    version = typeof conf === "object" && conf !== null ? Reflect.get(conf, "version") : undefined;
  } catch (e) {
    throw new Error(`cannot read the desktop version from ${confPath}: ${errorText(e)}`);
  }
  if (typeof version !== "string" || !LINUX_PACKAGE_VERSION_PATTERN.test(version)) {
    throw new Error(
      `${confPath}: version ${JSON.stringify(version)} does not match ${LINUX_PACKAGE_VERSION_PATTERN}`,
    );
  }
  return version;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The generated Linux packaging files (none elsewhere); V is read only on Linux, when not given. */
function plannedGenerated(
  platform: NodeJS.Platform,
  outDir: string,
  version: string | undefined,
): StagePlan["generated"] {
  if (platform !== "linux") return [];
  return linuxPackagingFiles(version ?? readDesktopVersion()).map((f) => ({
    path: join(outDir, LINUX_PACKAGING_DIR, f.name),
    content: f.content,
    mode: f.mode,
  }));
}

export function planDesktopStaging(
  inputs: StageInputs,
  outDir: string,
  version?: string,
): StagePlan {
  return {
    copies: plannedCopies(inputs, outDir).map(({ from, to }) => ({ from, to })),
    marker: { path: join(outDir, CHANNEL_MARKER), content: "desktop" },
    generated: plannedGenerated(inputs.platform, outDir, version),
  };
}

/** The sidecars and the marker: what tauri-build checks (externalBin/resources/frameworks). */
export function expectedSidecarPaths(
  platform: NodeJS.Platform,
  targetTriple: string,
  outDir: string,
): string[] {
  const inputs = { platform, targetTriple, gatewayPath: "", cliPath: "", sidecarDir: "" };
  return [...plannedCopies(inputs, outDir).map((c) => c.to), join(outDir, CHANNEL_MARKER)];
}

/** Every path a complete staging of `platform` leaves in `outDir`. */
export function expectedStagedPaths(
  platform: NodeJS.Platform,
  targetTriple: string,
  outDir: string,
  version?: string,
): string[] {
  return [
    ...expectedSidecarPaths(platform, targetTriple, outDir),
    ...plannedGenerated(platform, outDir, version).map((g) => g.path),
  ];
}

/**
 * The missing staged paths, plus on Linux a stale `linux/packages.conf.json` (one whose deb
 * relations name another version than V). Empty = complete.
 */
export function verifyStagedLayout(
  platform: NodeJS.Platform,
  targetTriple: string,
  outDir: string,
  version?: string,
): string[] {
  const v = platform === "linux" ? (version ?? readDesktopVersion()) : version;
  const problems = expectedStagedPaths(platform, targetTriple, outDir, v).filter(
    (p) => !existsSync(p),
  );
  if (platform === "linux" && v !== undefined) {
    const overlay = join(outDir, LINUX_PACKAGING_DIR, "packages.conf.json");
    if (existsSync(overlay)) {
      const staged = overlayVersion(overlay);
      if (staged !== v) {
        problems.push(
          `${overlay} (stale: its version is ${staged ?? "unreadable"}, tauri.conf.json is ${v})`,
        );
      }
    }
  }
  return problems;
}

/** The version the overlay's `conflicts[0]` (`nimbus-headless (<= V)`) names, or undefined. */
function overlayVersion(path: string): string | undefined {
  let conflicts: unknown;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    conflicts = ["bundle", "linux", "deb", "conflicts"].reduce<unknown>(
      (node, key) =>
        typeof node === "object" && node !== null ? Reflect.get(node, key) : undefined,
      parsed,
    );
  } catch {
    return undefined;
  }
  const first: unknown = Array.isArray(conflicts) ? conflicts[0] : undefined;
  if (typeof first !== "string") return undefined;
  const prefix = `${HEADLESS_PACKAGE} (<= `;
  if (!first.startsWith(prefix) || !first.endsWith(")")) return undefined;
  return first.slice(prefix.length, -1);
}

/** An `externalBin` destination: `<stem>-<triple><ext>` for one of the platform's stems. */
function isExecutableDest(path: string, platform: NodeJS.Platform): boolean {
  const name = basename(path);
  return externalBinStems(platform).some((stem) => name.startsWith(`${stem}-`));
}

export interface ExecuteDeps {
  chmod: (path: string, mode: number) => void;
}

/**
 * Copy, chmod, write the marker. `download-artifact` drops the execute bit, so every staged
 * executable is set to 0o755 off Windows (Windows has no such bit).
 */
export function executeStagingPlan(
  plan: StagePlan,
  platform: NodeJS.Platform,
  deps: ExecuteDeps = { chmod: chmodSync },
): void {
  const missing = plan.copies.map((c) => c.from).filter((p) => !existsSync(p));
  if (missing.length > 0) {
    throw new Error(`stage-desktop-sidecars: missing input(s):\n  ${missing.join("\n  ")}`);
  }
  for (const c of plan.copies) {
    mkdirSync(dirname(c.to), { recursive: true });
    copyFileSync(c.from, c.to);
  }
  mkdirSync(dirname(plan.marker.path), { recursive: true });
  writeFileSync(plan.marker.path, plan.marker.content);
  for (const g of plan.generated) {
    mkdirSync(dirname(g.path), { recursive: true });
    writeFileSync(g.path, g.content);
  }
  if (platform === "win32") return;
  for (const c of plan.copies) {
    if (isExecutableDest(c.to, platform)) deps.chmod(c.to, 0o755);
  }
  // Each its own mode, 0o644 included: writeFileSync's mode applies only to a new file.
  for (const g of plan.generated) deps.chmod(g.path, g.mode);
}

// ── CLI ─────────────────────────────────────────────────────────────────────────────────────

export interface CliIo {
  platform: NodeJS.Platform;
  /** The host's Rust target triple (`rustc --print host-tuple`). */
  hostTriple: () => string;
  /** Build the host's gateway, CLI and sidecars; returns the `--gateway/--cli/--sidecar-dir` paths. */
  runDev: () => { gatewayPath: string; cliPath: string; sidecarDir: string };
  out: (s: string) => void;
  err: (s: string) => void;
}

interface ParsedArgs {
  flags: Set<string>;
  values: Map<string, string>;
}

const VALUE_FLAGS = new Set(["--gateway", "--cli", "--sidecar-dir", "--target-triple", "--out"]);
const BOOLEAN_FLAGS = new Set(["--verify", "--dev"]);

function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? "";
    if (VALUE_FLAGS.has(a)) {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} needs a value`);
      values.set(a, v);
      i += 1;
    } else if (BOOLEAN_FLAGS.has(a)) {
      flags.add(a);
    } else {
      // A typo such as `--verfy` must not fall through to a full staging run.
      const valid = [...BOOLEAN_FLAGS, ...VALUE_FLAGS].join(", ");
      throw new Error(`unknown argument "${a}"; valid flags: ${valid}`);
    }
  }
  return { flags, values };
}

/** The one "the staged layout is incomplete" message. */
export function formatMissing(missing: readonly string[], what: string): string {
  return (
    `stage-desktop-sidecars: ${what}:\n  ${missing.join("\n  ")}\n` +
    `The desktop app bundles the gateway, the CLI and their sidecars — ${STAGE_HINT} ` +
    "to build and stage them for this machine.\n"
  );
}

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  try {
    return stage(parseArgs(argv), io);
  } catch (e) {
    io.err(`stage-desktop-sidecars: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

function stage(args: ParsedArgs, io: CliIo): number {
  const outDir = resolve(args.values.get("--out") ?? DEFAULT_OUT_DIR);
  const triple = args.values.get("--target-triple") ?? io.hostTriple();
  // Linux packages embed V; read it once, before `--dev`'s long build, for staging and `--verify`.
  const version = io.platform === "linux" ? readDesktopVersion() : undefined;

  if (args.flags.has("--verify")) {
    const missing = verifyStagedLayout(io.platform, triple, outDir, version);
    if (missing.length > 0) {
      io.err(formatMissing(missing, "the staged desktop layout is incomplete"));
      return 1;
    }
    io.out(`stage-desktop-sidecars: ${outDir} is complete for ${triple}\n`);
    return 0;
  }

  const source = args.flags.has("--dev") ? io.runDev() : readInputs(args);
  if (typeof source === "string") {
    io.err(`stage-desktop-sidecars: ${source}\n`);
    return 2;
  }
  const plan = planDesktopStaging(
    { platform: io.platform, targetTriple: triple, ...source },
    outDir,
    version,
  );
  const missing = plan.copies.map((c) => c.from).filter((p) => !existsSync(p));
  if (missing.length > 0) {
    io.err(formatMissing(missing, "missing input file(s)"));
    return 1;
  }
  executeStagingPlan(plan, io.platform);
  const count = plan.copies.length + 1 + plan.generated.length;
  io.out(`stage-desktop-sidecars: staged ${String(count)} files into ${outDir}\n`);
  return 0;
}

function readInputs(
  args: ParsedArgs,
): { gatewayPath: string; cliPath: string; sidecarDir: string } | string {
  const gatewayPath = args.values.get("--gateway");
  const cliPath = args.values.get("--cli");
  const sidecarDir = args.values.get("--sidecar-dir");
  if (gatewayPath === undefined || cliPath === undefined || sidecarDir === undefined) {
    return `--gateway, --cli and --sidecar-dir are required (or pass --dev, or --verify); ${STAGE_HINT}`;
  }
  return {
    gatewayPath: resolve(gatewayPath),
    cliPath: resolve(cliPath),
    sidecarDir: resolve(sidecarDir),
  };
}

if (import.meta.main) {
  const { hostIo } = await import("./stage-desktop-dev.ts");
  process.exit(await runCli(process.argv.slice(2), hostIo()));
}
