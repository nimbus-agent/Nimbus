/**
 * Shared fixtures for the tests that run the headless installers' shell code (`install.sh`, the
 * `.pkg` preinstall/postinstall written by `package-macos-installer.sh`, `uninstall-nimbus.sh`).
 *
 * Safety: every run gets a temp HOME, a temp stage dir and an explicit env (never the caller's
 * HOME), `NIMBUS_SYSTEM_APPS_DIR` inside the temp dir, and an unroutable download base URL.
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const INSTALL_SH = join("scripts", "install", "unix", "install.sh");
export const PKG_BUILDER = join("scripts", "package-macos-installer.sh");
export const UNINSTALL_SH = join("scripts", "macos", "uninstall-nimbus.sh");

/** R-REVERSE's exact text, byte for byte. */
export const DESKTOP_MESSAGE =
  "The Nimbus desktop app is installed and already includes the nimbus CLI. Uninstall the desktop app first if you want a CLI-only install.";

/** An address nothing listens on, so a regression shows as a fetch error, never a download. */
export const UNROUTABLE_BASE_URL = "http://127.0.0.1:9";

export const SH_TEST_TIMEOUT_MS = 60_000;

/** The host's PATH, the only variable an installer run inherits. */
export const HOST_PATH = process.env["PATH"] ?? "/usr/bin:/bin";

export interface ShFixture {
  work: string;
  home: string;
  stage: string;
  /** The `NIMBUS_SYSTEM_APPS_DIR` seam's value: `<work>/Applications`. */
  apps: string;
  localBin: string;
}

const created: string[] = [];

/** A fresh work dir with `home/`, and `stage/` holding install.sh (plus fake binaries if asked). */
export async function makeShFixture(withBinaries: boolean): Promise<ShFixture> {
  const work = realpathSync(await mkdtemp(join(tmpdir(), "nimbus-sh-fixture-")));
  created.push(work);
  const home = join(work, "home");
  const stage = join(work, "stage");
  await mkdir(home, { recursive: true });
  await mkdir(stage, { recursive: true });
  await copyFile(INSTALL_SH, join(stage, "install.sh"));
  if (withBinaries) {
    for (const name of ["nimbus", "nimbus-gateway"]) {
      await writeExecutable(join(stage, name), "#!/bin/sh\necho new\n");
    }
  }
  return {
    work,
    home,
    stage,
    apps: join(work, "Applications"),
    localBin: join(home, ".local", "bin"),
  };
}

export async function removeShFixtures(): Promise<void> {
  for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true });
}

export async function writeExecutable(path: string, text: string): Promise<void> {
  await writeFile(path, text);
  await chmod(path, 0o755);
}

/** `<bundle>/Contents/MacOS/<name>` holding `text`; returns its path. */
export async function makeBundleExe(bundle: string, name: string, text: string): Promise<string> {
  const dir = join(bundle, "Contents", "MacOS");
  await mkdir(dir, { recursive: true });
  const exe = join(dir, name);
  await writeExecutable(exe, text);
  return exe;
}

/** The env every installer run gets: nothing inherited but PATH. */
export function installerEnv(
  f: ShFixture,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    HOME: f.home,
    PATH: HOST_PATH,
    SHELL: "/bin/zsh",
    NIMBUS_SYSTEM_APPS_DIR: f.apps,
    NIMBUS_INSTALL_BASE_URL: UNROUTABLE_BASE_URL,
    ...extra,
  };
}

export interface ShResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

/** `sh <script> <args…>` with exactly `env`, stdin closed. */
export function runSh(script: string, args: string[], env: Record<string, string>): ShResult {
  const r = spawnSync("sh", [script, ...args], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { stdout: r.stdout, stderr: r.stderr, exitCode: r.status };
}

/**
 * The body of a quoted (`<<'EOF'`) heredoc that `package-macos-installer.sh` writes to
 * `${SCRIPTS}/<name>`. Quoted, so the body is the script byte for byte.
 */
export function extractPkgScript(
  builderSource: string,
  name: "preinstall" | "postinstall",
): string {
  const opener = `cat > "\${SCRIPTS}/${name}" <<'EOF'\n`;
  const start = builderSource.indexOf(opener);
  if (start === -1) throw new Error(`package-macos-installer.sh writes no quoted ${name} heredoc`);
  const bodyStart = start + opener.length;
  const end = builderSource.indexOf("\nEOF\n", bodyStart);
  if (end === -1) throw new Error(`unterminated ${name} heredoc`);
  return `${builderSource.slice(bodyStart, end)}\n`;
}
