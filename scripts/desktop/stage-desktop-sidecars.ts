#!/usr/bin/env bun
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
 *   - `nimbus-channel`, holding `desktop` with no newline — the install-channel marker.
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
}

export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const DEFAULT_OUT_DIR = join(REPO_ROOT, "packages", "ui", "src-tauri", "binaries");
export const STAGE_HINT = "run `bun run desktop:stage -- --dev` from the repo root";
export const CHANNEL_MARKER = "nimbus-channel";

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

export function planDesktopStaging(inputs: StageInputs, outDir: string): StagePlan {
  return {
    copies: plannedCopies(inputs, outDir).map(({ from, to }) => ({ from, to })),
    marker: { path: join(outDir, CHANNEL_MARKER), content: "desktop" },
  };
}

/** Every path a complete staging of `platform` leaves in `outDir`. */
export function expectedStagedPaths(
  platform: NodeJS.Platform,
  targetTriple: string,
  outDir: string,
): string[] {
  const plan = planDesktopStaging(
    { platform, targetTriple, gatewayPath: "", cliPath: "", sidecarDir: "" },
    outDir,
  );
  return [...plan.copies.map((c) => c.to), plan.marker.path];
}

/** The missing staged paths (empty = complete). */
export function verifyStagedLayout(
  platform: NodeJS.Platform,
  targetTriple: string,
  outDir: string,
): string[] {
  return expectedStagedPaths(platform, targetTriple, outDir).filter((p) => !existsSync(p));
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
  if (platform === "win32") return;
  for (const c of plan.copies) {
    if (isExecutableDest(c.to, platform)) deps.chmod(c.to, 0o755);
  }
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

  if (args.flags.has("--verify")) {
    const missing = verifyStagedLayout(io.platform, triple, outDir);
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
  );
  const missing = plan.copies.map((c) => c.from).filter((p) => !existsSync(p));
  if (missing.length > 0) {
    io.err(formatMissing(missing, "missing input file(s)"));
    return 1;
  }
  executeStagingPlan(plan, io.platform);
  io.out(`stage-desktop-sidecars: staged ${String(plan.copies.length + 1)} files into ${outDir}\n`);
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
