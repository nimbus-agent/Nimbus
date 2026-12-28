import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { envGet } from "./env.ts";
import { type CliProfile, readCliProfile } from "./lib/active-profile.ts";
import { demoModeRequested, deriveDemoPaths } from "./lib/demo-root.ts";
import { defaultPosixSocketDir, effectiveUid, envNonEmpty } from "./lib/socket-dir.ts";

/**
 * What is known whatever the chosen profile is: enough for every command that only talks to the
 * running gateway. It names no profile folder, so a command that needs one does not compile until it
 * asks {@link requireProfilePaths}.
 */
export type CliBasePaths = {
  /** Always the normal data folder: `gateway.json`, the proof key file. */
  runtimeDir: string;
  /** Always the normal config folder: the profile marker and the settings-only profile files. */
  baseConfigDir: string;
  socketPath: string;
  /** Set by `deriveDemoPaths` when the demo root is active (invariant I41). See `lib/demo-root.ts`. */
  demo?: true;
};

/** Where things are, before the profile is opened. */
export type CliPlatformFolders = CliBasePaths & {
  configDir: string;
  dataDir: string;
  logDir: string;
  extensionsDir: string;
  tempDir: string;
  sandboxDir: string;
};

export type CliPlatformPaths = CliPlatformFolders & {
  profile: CliProfile;
};

export function resolveSocketPath(): string {
  const envOverride = envGet("NIMBUS_GATEWAY_SOCKET");
  if (envOverride !== undefined && envOverride.length > 0) {
    return envOverride;
  }
  return defaultSocketPath();
}

const SOCKET_FILE = "nimbus-gateway.sock";

function defaultSocketPath(): string {
  switch (process.platform) {
    case "win32":
      return String.raw`\\.\pipe\nimbus-gateway`;
    // IPC secrets S5: with TMPDIR / XDG_RUNTIME_DIR unset or empty, a private
    // `<tmp>/nimbus-<euid>` folder — the gateway's derivation (`lib/socket-dir.ts`).
    case "darwin":
      return join(defaultPosixSocketDir("darwin", envGet, effectiveUid(), tmpdir()), SOCKET_FILE);
    default:
      return join(defaultPosixSocketDir("linux", envGet, effectiveUid(), tmpdir()), SOCKET_FILE);
  }
}

/**
 * Test/CI seam for relocating the config directory.
 *
 * Mirrors `configDirOverride()` in gateway/src/platform/paths.ts and MUST stay
 * in step with it: `nimbus init` writes nimbus.toml through this module while
 * the gateway reads it through that one, so a one-sided override would have the
 * CLI writing config the gateway never reads.
 *
 * Only `configDir` moves — `dataDir`, `socketPath`, and `extensionsDir`
 * deliberately do not, so this cannot silently repoint a live gateway's
 * database or socket.
 */
function configDirOverride(): string | undefined {
  const v = envGet("NIMBUS_CONFIG_DIR");
  return v !== undefined && v.length > 0 ? v : undefined;
}

function realCliPlatformFolders(): CliPlatformFolders {
  switch (process.platform) {
    case "win32": {
      const appData = envGet("APPDATA");
      const localAppData = envGet("LOCALAPPDATA");
      if (appData === undefined || appData.length === 0) {
        throw new Error("APPDATA is not set. Nimbus requires a standard Windows user profile.");
      }
      if (localAppData === undefined || localAppData.length === 0) {
        throw new Error(
          "LOCALAPPDATA is not set. Nimbus requires a standard Windows user profile.",
        );
      }
      const configDir = configDirOverride() ?? join(appData, "Nimbus");
      const dataDir = join(localAppData, "Nimbus", "data");
      return {
        runtimeDir: dataDir,
        baseConfigDir: configDir,
        configDir,
        dataDir,
        logDir: join(dataDir, "logs"),
        socketPath: resolveSocketPath(),
        extensionsDir: join(localAppData, "Nimbus", "extensions"),
        tempDir: join(tmpdir(), "nimbus"),
        sandboxDir: join(localAppData, "Nimbus", "sandbox"),
      };
    }
    case "darwin": {
      const root = join(homedir(), "Library", "Application Support", "Nimbus");
      const configDir = configDirOverride() ?? root;
      return {
        runtimeDir: root,
        baseConfigDir: configDir,
        configDir,
        dataDir: root,
        logDir: join(root, "logs"),
        socketPath: resolveSocketPath(),
        extensionsDir: join(root, "extensions"),
        tempDir: join(tmpdir(), "nimbus"),
        sandboxDir: join(homedir(), "Library", "Caches", "Nimbus", "sandbox"),
      };
    }
    default: {
      const home = homedir();
      // An exported-but-empty variable reads as unset: honouring it gave a relative path (S5).
      const configRoot = envNonEmpty(envGet, "XDG_CONFIG_HOME") ?? join(home, ".config");
      const dataRoot = envNonEmpty(envGet, "XDG_DATA_HOME") ?? join(home, ".local", "share");
      const cacheRoot = envNonEmpty(envGet, "XDG_CACHE_HOME") ?? join(home, ".cache");
      const configDir = configDirOverride() ?? join(configRoot, "nimbus");
      const dataDir = join(dataRoot, "nimbus");
      return {
        runtimeDir: dataDir,
        baseConfigDir: configDir,
        configDir,
        dataDir,
        logDir: join(dataDir, "logs"),
        socketPath: resolveSocketPath(),
        extensionsDir: join(dataDir, "extensions"),
        tempDir: join(tmpdir(), "nimbus"),
        sandboxDir: join(cacheRoot, "nimbus", "sandbox"),
      };
    }
  }
}

function cliFolders(): CliPlatformFolders {
  // Checked FIRST: a refusal (bad NIMBUS_DEMO value, or demo + a real-root override) must win
  // over everything, including a missing APPDATA.
  const demo = demoModeRequested(envGet);
  const real = realCliPlatformFolders();
  return demo ? deriveDemoPaths(real) : real;
}

/** Never fails because of the chosen profile. */
export function getCliBasePaths(): CliBasePaths {
  const { runtimeDir, baseConfigDir, socketPath, demo } = cliFolders();
  return { runtimeDir, baseConfigDir, socketPath, ...(demo === true ? { demo } : {}) };
}

/**
 * For a command that opens the profile's own files. The one place that decides which profile the CLI
 * means; `env` is where `NIMBUS_PROFILE` is read from (default: this process's).
 */
export function requireProfilePaths(env?: (k: string) => string | undefined): CliPlatformPaths {
  const folders = cliFolders();
  return { ...folders, profile: readCliProfile(folders.baseConfigDir, env) };
}

/**
 * Where the CLI's own log and first-line banner read from: the profile's folders, or the normal ones
 * when the profile cannot be opened.
 */
export function cliOwnPaths(
  base: CliBasePaths,
  open: () => Pick<CliPlatformPaths, "dataDir" | "logDir"> = requireProfilePaths,
): Pick<CliPlatformPaths, "dataDir" | "logDir"> {
  try {
    const { dataDir, logDir } = open();
    return { dataDir, logDir };
  } catch {
    return { dataDir: base.runtimeDir, logDir: join(base.runtimeDir, "logs") };
  }
}
