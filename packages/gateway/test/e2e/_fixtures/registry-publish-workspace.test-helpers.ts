// The publish-to-run e2e's workspace: isolated per-user directories and git configuration, the
// CLI and registry-action subprocesses, the fake ssh, and the gateway boot over the signed tree.

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { PlatformPaths } from "../../../src/platform/paths.ts";
import { CLI_ENTRY, installedPackageDir, REPO, RUNNER } from "./confined-spawn.test-helpers.ts";
import { until } from "./scripted-ipc-client.test-helpers.ts";

const ACTION_MAIN = join(REPO, "packages", "github-actions", "registry-action", "src", "main.ts");

/** The commit identity the test's own git calls use; the isolated global config has none. */
const GIT_IDENTITY = [
  "-c",
  "user.name=test",
  "-c",
  "user.email=test@example.invalid",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.autocrlf=false",
];

/** Any 40-hex commit: a dev build has no embedded release commit for `init --github` to pin. */
export const ACTION_REF = "0123456789abcdef0123456789abcdef01234567";
export const REGISTRY_REPO = "nimbus-e2e/extensions";
export const REGISTRY_NAME = "e2e";
export const EXT_NAME = "echo_ext";
export const EXT_VERSION = "0.1.0";

export type Run = { code: number; stdout: string; stderr: string };

export async function run(
  argv: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<Run> {
  const proc = Bun.spawn(argv, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

export function describeRun(what: string, r: Run): string {
  return `${what} exited ${String(r.code)}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;
}

/** Links the two dependencies the scaffolded project needs to build from this checkout. */
export function linkBuildDependencies(project: string): void {
  // `bun install` would reach the npm registry; the two dependencies are linked from this
  // checkout instead, for the BUILD only: the bundle carries them, and the published package
  // never holds node_modules.
  mkdirSync(join(project, "node_modules", "@modelcontextprotocol"), { recursive: true });
  symlinkSync(
    realpathSync(installedPackageDir("@modelcontextprotocol/sdk", join(REPO, "packages", "cli"))),
    join(project, "node_modules", "@modelcontextprotocol", "sdk"),
    "junction",
  );
  symlinkSync(
    realpathSync(installedPackageDir("zod", join(REPO, "packages", "cli"))),
    join(project, "node_modules", "zod"),
    "junction",
  );
}

/** The author's, maintainer's and action's directories under `tmp`, and every way to run in them. */
export function createPublishWorkspace(tmp: string) {
  // Every per-user directory the CLI resolves points inside `tmp` (as mcp-capture.e2e.test.ts),
  // so no CLI subprocess can read the developer's config, data, keys or live gateway.
  const user = {
    roaming: join(tmp, "user", "roaming"),
    local: join(tmp, "user", "local"),
    home: join(tmp, "user", "home"),
    xdgConfig: join(tmp, "user", "xdg-config"),
    xdgData: join(tmp, "user", "xdg-data"),
    run: join(tmp, "user", "run"),
    tmp: join(tmp, "user", "tmp"),
  };
  const authorDir = join(tmp, "author");
  const project = join(authorDir, EXT_NAME);
  const publisherKey = join(tmp, "keys", "publisher-key");
  const registryKey = join(tmp, "keys", "registry-key");
  const registryDir = join(tmp, "registry");
  const initSite = join(tmp, "registry-site");
  const origin = join(tmp, "origin.git");
  const originUrl = pathToFileURL(origin).href;
  const publishClone = join(tmp, "publish-clone");
  const sshLog = join(tmp, "fake-ssh.log");
  const signWorkspace = join(tmp, "sign-workspace");
  const servedSite = join(tmp, "served-site");

  /** An empty global git config: no developer `insteadOf`, `sshCommand` or identity applies. */
  const emptyGitConfig = join(tmp, "user", "empty-gitconfig");

  /**
   * `base` with every per-user directory pointed inside `tmp` and git's configuration isolated:
   * no system or global config, and none of the environment variables that override a
   * repository's own `core.sshCommand` or inject config (`GIT_SSH_COMMAND` and `GIT_SSH` take
   * precedence over it; `GIT_CONFIG_*` can set anything). Every child that runs git gets this,
   * so the clone's fake ssh is the only way its github-shaped origin can be reached.
   */
  function isolatedEnv(
    base: Record<string, string | undefined>,
    extra: Record<string, string> = {},
  ): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(base)) {
      if (v !== undefined) env[k] = v;
    }
    for (const k of Object.keys(env)) {
      if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)) delete env[k];
    }
    for (const k of [
      "NIMBUS_DEMO",
      "NIMBUS_CONFIG_DIR",
      "NIMBUS_GATEWAY_SOCKET",
      "NIMBUS_PROFILE",
      "NIMBUS_SCRIPT_CONSENT_SOURCE",
      "GIT_SSH_COMMAND",
      "GIT_SSH",
      "GIT_SSH_VARIANT",
      "GIT_CONFIG_PARAMETERS",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG",
      "GIT_DIR",
      "GIT_WORK_TREE",
      // The rest of the repository-location variables a git hook running the tests can set.
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_COMMON_DIR",
      "GIT_NAMESPACE",
      "GIT_PREFIX",
      "GIT_CEILING_DIRECTORIES",
    ]) {
      delete env[k];
    }
    return {
      ...env,
      APPDATA: user.roaming,
      LOCALAPPDATA: user.local,
      HOME: user.home,
      USERPROFILE: user.home,
      XDG_CONFIG_HOME: user.xdgConfig,
      XDG_DATA_HOME: user.xdgData,
      XDG_RUNTIME_DIR: user.run,
      TMPDIR: user.tmp,
      TEMP: user.tmp,
      TMP: user.tmp,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: emptyGitConfig,
      ...extra,
    };
  }

  /** The env every CLI subprocess gets; `base` lets a test seed the OUTER env it is built from. */
  function cliEnv(
    extra: Record<string, string> = {},
    base: Record<string, string | undefined> = process.env,
  ): Record<string, string> {
    return isolatedEnv(base, extra);
  }

  /** The test's own git calls, under the same isolated config (identity passed explicitly). */
  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", [...GIT_IDENTITY, ...args], {
      cwd,
      env: isolatedEnv(process.env),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }).toString("utf8");
  }

  /** How many times the fake ssh has served a fetch so far. */
  function uploadPackCount(): number {
    if (!existsSync(sshLog)) return 0;
    return readFileSync(sshLog, "utf8")
      .split("\n")
      .filter((l) => l.startsWith("git-upload-pack")).length;
  }

  /** The data dir the CLI resolves under `cliEnv()` (mirrors packages/cli/src/paths.ts). */
  function cliDataDir(): string {
    if (process.platform === "win32") return join(user.local, "Nimbus", "data");
    if (process.platform === "darwin") {
      return join(user.home, "Library", "Application Support", "Nimbus");
    }
    return join(user.xdgData, "nimbus");
  }

  function cli(
    args: string[],
    cwd: string,
    extra?: Record<string, string>,
    base?: Record<string, string | undefined>,
  ): Promise<Run> {
    return run(["bun", CLI_ENTRY, ...args], cwd, cliEnv(extra, base));
  }

  async function action(
    mode: "check" | "sign",
    workspace: string,
    extra: Record<string, string>,
  ): Promise<Run> {
    return run(
      ["bun", ACTION_MAIN],
      workspace,
      isolatedEnv(process.env, {
        INPUT_MODE: mode,
        GITHUB_WORKSPACE: workspace,
        GITHUB_STEP_SUMMARY: join(tmp, `summary-${mode}.md`),
        ...extra,
      }),
    );
  }

  /** A path as the shell that runs `core.sshCommand` reads it. */
  const posix = (p: string): string => p.replaceAll("\\", "/");

  /** Writes the fake ssh that serves the local bare repository; returns its path. */
  function writeFakeSsh(): string {
    const fakeSsh = join(tmp, "fake-ssh.sh");
    writeFileSync(
      fakeSsh,
      [
        "#!/bin/sh",
        "for last; do :; done",
        `printf '%s\\n' "$last" >> '${posix(sshLog)}'`,
        'case "$last" in',
        `  git-upload-pack*) exec git upload-pack '${posix(origin)}' ;;`,
        `  git-receive-pack*) exec git receive-pack '${posix(origin)}' ;;`,
        "esac",
        'echo "fake-ssh: unexpected remote command: $last" >&2',
        "exit 1",
        "",
      ].join("\n"),
    );
    return fakeSsh;
  }

  function writeTrapSsh(): { trapSsh: string; trapMarker: string } {
    // A trap ssh: records that it ran and fails, so nothing it is handed is ever contacted.
    const trapSsh = join(tmp, "trap-ssh.sh");
    const trapMarker = join(tmp, "trap-ssh.marker");
    writeFileSync(
      trapSsh,
      ["#!/bin/sh", `printf 'ran\\n' >> '${posix(trapMarker)}'`, "exit 1", ""].join("\n"),
    );
    return { trapSsh, trapMarker };
  }

  return {
    user,
    authorDir,
    project,
    publisherKey,
    registryKey,
    registryDir,
    initSite,
    origin,
    originUrl,
    publishClone,
    sshLog,
    signWorkspace,
    servedSite,
    emptyGitConfig,
    isolatedEnv,
    cliEnv,
    git,
    uploadPackCount,
    cliDataDir,
    cli,
    action,
    writeFakeSsh,
    writeTrapSsh,
    posix,
  };
}

/** Boots the gateway runner over `paths` and waits until it has bound. */
export async function bootPublishGateway(
  paths: PlatformPaths,
): Promise<ReturnType<typeof Bun.spawn>> {
  let gatewayLog = "";
  const proc = Bun.spawn(["bun", RUNNER], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    env: {
      ...(process.env as Record<string, string>),
      NIMBUS_E2E_PATHS_JSON: JSON.stringify(paths),
      NIMBUS_SKIP_EMBEDDING_RUNTIME: "1",
      NIMBUS_NOTIFICATIONS: "off",
    },
  });
  const collect = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) gatewayLog += decoder.decode(chunk);
  };
  void collect(proc.stderr as ReadableStream<Uint8Array>);
  void collect(proc.stdout as ReadableStream<Uint8Array>);
  try {
    await until(
      () => (gatewayLog.includes("[gateway] ready (e2e)") ? true : undefined),
      "gateway bind",
      60_000,
    );
  } catch (e) {
    // The caller holds no handle yet, so its clean-up cannot stop this process.
    proc.kill();
    await proc.exited.catch(() => {});
    throw new Error(
      `${e instanceof Error ? e.message : String(e)}\n--- gateway output (tail) ---\n${gatewayLog.slice(-6000)}`,
    );
  }
  return proc;
}
