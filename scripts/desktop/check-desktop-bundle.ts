import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import { isCredentialRefusal } from "../lib/connector-boot-refusal.ts";
import {
  CHANNEL_MARKER,
  expectedSidecarPaths,
  externalBinStems,
} from "./stage-desktop-sidecars.ts";

/**
 * Is what `tauri build` left in `target/release` a working desktop app? Every sidecar the stager
 * names must be in it and not empty, the channel marker must say the right channel, and the
 * packaged CLI and gateway must run. No gateway is started.
 *
 * Where the sidecars are: Windows beside the app's executable; macOS inside the `.app`; Linux inside
 * the `.deb` and the AppImage, which this unpacks. The Linux programs run from the `.deb`, because
 * `tauri build` patches the ones in the AppImage and a patched Bun binary crashes
 * (`repack-appimage.sh`).
 */

export interface ProgramRequest {
  cmd: string[];
  cwd?: string;
  env?: Record<string, string>;
  input?: string;
  /** Stop the program once its stdout holds this. */
  until?: string;
}

export interface ProgramResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type RunProgram = (request: ProgramRequest) => Promise<ProgramResult>;

export interface BundleCheck {
  /** `packages/ui/src-tauri/target/release`. */
  releaseDir: string;
  platform: NodeJS.Platform;
  /** An empty folder: packages are unpacked into it, and the programs' home folders are under it. */
  scratchDir: string;
  run: RunProgram;
}

const CONNECTOR_ID = "github";
const RUN_LIMIT_MS = 120_000;

const INITIALIZE = `${JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "bundle-check", version: "0" },
  },
})}\n`;

export const spawnProgram: RunProgram = async ({ cmd, cwd, env, input, until }) => {
  const proc = Bun.spawn(cmd, {
    ...(cwd === undefined ? {} : { cwd }),
    ...(env === undefined ? {} : { env }),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    timeout: RUN_LIMIT_MS,
    killSignal: "SIGKILL",
  });
  if (input === undefined) {
    await proc.stdin.end();
  } else {
    proc.stdin.write(input);
    await proc.stdin.flush();
  }
  const stderr = new Response(proc.stderr).text();
  const decoder = new TextDecoder();
  let stdout = "";
  for await (const chunk of proc.stdout) {
    stdout += decoder.decode(chunk, { stream: true });
    if (until !== undefined && stdout.includes(until)) {
      proc.kill();
      break;
    }
  }
  const code = await proc.exited;
  return { code, stdout, stderr: await stderr };
};

/** One place the sidecars must be: an app folder or an unpacked package. */
interface Tree {
  root: string;
  marker: "desktop" | "apt";
  /** The folder of `name` inside `root`. */
  folderOf: (name: string) => string[];
}

interface Layout {
  trees: Tree[];
  /** The tree whose programs run; absent when it could not be produced. */
  runFrom: Tree | undefined;
  problems: string[];
}

/** The names the sidecars have in a built app: what the stager writes, without the target triple. */
export function sidecarNames(platform: NodeJS.Platform): string[] {
  const triple = "TRIPLE";
  return expectedSidecarPaths(platform, triple, ".").map((p) =>
    basename(p).replace(`-${triple}`, ""),
  );
}

function isExecutable(name: string, platform: NodeJS.Platform): boolean {
  return externalBinStems(platform).includes(name.replace(/\.exe$/, ""));
}

function filesEnding(dir: string, suffix: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(suffix)) : [];
}

function only(dir: string, suffix: string): { path: string } | { problem: string } {
  const found = filesEnding(dir, suffix);
  const [name] = found;
  if (found.length !== 1 || name === undefined) {
    return { problem: `expected one ${suffix} in ${dir}, found ${String(found.length)}` };
  }
  return { path: join(dir, name) };
}

function windowsLayout({ releaseDir }: BundleCheck): Layout {
  const tree: Tree = { root: releaseDir, marker: "desktop", folderOf: () => [] };
  return { trees: [tree], runFrom: tree, problems: [] };
}

function macLayout({ releaseDir, platform }: BundleCheck): Layout {
  const app = only(join(releaseDir, "bundle", "macos"), ".app");
  if ("problem" in app) return { trees: [], runFrom: undefined, problems: [app.problem] };
  const tree: Tree = {
    root: join(app.path, "Contents"),
    marker: "desktop",
    folderOf: (name) => {
      if (name === CHANNEL_MARKER) return ["Resources"];
      return isExecutable(name, platform) ? ["MacOS"] : ["Frameworks"];
    },
  };
  return { trees: [tree], runFrom: tree, problems: [] };
}

interface LinuxPackage {
  suffix: string;
  dir: string;
  marker: Tree["marker"];
  /** Unpacks `file` under `into` and answers the folder holding `usr/`. */
  unpack: (file: string, into: string) => { request: ProgramRequest; root: string };
}

const LINUX_PACKAGES: readonly LinuxPackage[] = [
  {
    suffix: ".deb",
    dir: "deb",
    marker: "apt",
    unpack: (file, into) => ({ request: { cmd: ["dpkg-deb", "-x", file, into] }, root: into }),
  },
  {
    suffix: ".AppImage",
    dir: "appimage",
    marker: "desktop",
    unpack: (file, into) => ({
      request: {
        cmd: [file, "--appimage-extract"],
        cwd: into,
        // Runs without FUSE, which GitHub runners do not have.
        env: { APPIMAGE_EXTRACT_AND_RUN: "1", PATH: process.env["PATH"] ?? "" },
      },
      root: join(into, "squashfs-root"),
    }),
  },
];

async function linuxLayout({
  releaseDir,
  platform,
  scratchDir,
  run,
}: BundleCheck): Promise<Layout> {
  const layout: Layout = { trees: [], runFrom: undefined, problems: [] };
  for (const pkg of LINUX_PACKAGES) {
    const file = only(join(releaseDir, "bundle", pkg.dir), pkg.suffix);
    if ("problem" in file) {
      layout.problems.push(file.problem);
      continue;
    }
    const into = join(scratchDir, pkg.dir);
    mkdirSync(into, { recursive: true });
    const { request, root } = pkg.unpack(file.path, into);
    const result = await run(request);
    if (result.code !== 0) {
      layout.problems.push(`could not unpack ${file.path}: ${result.stderr.trim()}`);
      continue;
    }
    const tree: Tree = {
      root,
      marker: pkg.marker,
      folderOf: (name) =>
        isExecutable(name, platform) ? ["usr", "bin"] : ["usr", "lib", "Nimbus"],
    };
    layout.trees.push(tree);
    if (pkg.suffix === ".deb") layout.runFrom = tree;
  }
  return layout;
}

function pathIn(tree: Tree, name: string): string {
  return join(tree.root, ...tree.folderOf(name), name);
}

/** What is wrong with the channel marker at `path`, if anything. */
function markerProblem(path: string, expected: string): string | undefined {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return `${path} is missing`;
  }
  if (content === expected) return undefined;
  return content === "" ? `${path} is empty` : `${path} holds "${content}", expected "${expected}"`;
}

/** What is wrong with the program at `path`, if anything. */
function programProblem(path: string): string | undefined {
  const size = statSync(path, { throwIfNoEntry: false })?.size;
  if (size === undefined) return `${path} is missing`;
  return size === 0 ? `${path} is empty` : undefined;
}

function fileProblems(tree: Tree, platform: NodeJS.Platform): string[] {
  return sidecarNames(platform).flatMap((name) => {
    const path = pathIn(tree, name);
    const problem =
      name === CHANNEL_MARKER ? markerProblem(path, tree.marker) : programProblem(path);
    return problem === undefined ? [] : [problem];
  });
}

/** Home and data folders under `scratchDir`, so that no program sees the user's own. */
function isolatedEnv(scratchDir: string): Record<string, string> {
  const home = join(scratchDir, "home");
  mkdirSync(home, { recursive: true });
  const env: Record<string, string> = {};
  for (const name of ["PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  for (const name of [
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_RUNTIME_DIR",
  ]) {
    env[name] = join(home, name);
  }
  return env;
}

function failure(program: string, result: ProgramResult): string {
  const said = result.stderr.trim() || result.stdout.trim() || "nothing";
  return `${program} exited ${String(result.code)}: ${said.slice(0, 500)}`;
}

async function programProblems(tree: Tree, check: BundleCheck): Promise<string[]> {
  const ext = check.platform === "win32" ? ".exe" : "";
  const cli = pathIn(tree, `nimbus${ext}`);
  const gateway = pathIn(tree, `nimbus-gateway${ext}`);
  const env = isolatedEnv(check.scratchDir);
  const problems: string[] = [];

  if (existsSync(cli)) {
    const result = await check.run({ cmd: [cli, "--version"], env });
    if (result.code !== 0 || !/^\d+\.\d+\.\d+/m.test(result.stdout)) {
      problems.push(failure(`${cli} --version`, result));
    }
  }
  if (existsSync(gateway)) {
    const result = await check.run({
      cmd: [gateway, "__nimbus-connector", CONNECTOR_ID],
      env,
      input: INITIALIZE,
      until: '"serverInfo"',
    });
    const answered = result.stdout.includes('"serverInfo"');
    const refused = result.code !== 0 && isCredentialRefusal(result.stderr);
    if (!answered && !refused) {
      problems.push(failure(`${gateway} __nimbus-connector ${CONNECTOR_ID}`, result));
    }
  }
  return problems;
}

async function layoutOf(check: BundleCheck): Promise<Layout> {
  if (check.platform === "win32") return windowsLayout(check);
  if (check.platform === "darwin") return macLayout(check);
  return linuxLayout(check);
}

/** What is wrong with the built app; empty when nothing is. */
export async function checkDesktopBundle(check: BundleCheck): Promise<string[]> {
  const bundle = join(check.releaseDir, "bundle");
  if (!existsSync(bundle)) {
    return [`no desktop build: ${bundle} does not exist (run \`bunx tauri build\` in packages/ui)`];
  }
  const layout = await layoutOf(check);
  const problems = [...layout.problems];
  for (const tree of layout.trees) problems.push(...fileProblems(tree, check.platform));
  if (layout.runFrom !== undefined) {
    problems.push(...(await programProblems(layout.runFrom, check)));
  }
  return problems;
}
