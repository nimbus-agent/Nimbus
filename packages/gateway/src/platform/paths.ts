import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type ProfileSource, resolveActiveProfile } from "../config/active-profile.ts";
import { demoModeRequested, deriveDemoPaths } from "./demo-root.ts";
import { processEnvGet } from "./env-access.ts";
import { PlatformInitError } from "./errors.ts";
import { defaultPosixSocketDir, effectiveUid, envNonEmpty } from "./socket-dir.ts";

/** The profile this process runs, resolved once with its paths. */
export interface PlatformProfile {
  readonly name: string;
  /** True for a profile with its own root; none exists yet. */
  readonly separate: boolean;
  readonly source: ProfileSource;
  /** A separate profile's id, which scopes its credential store. */
  readonly scope?: string;
}

/** Where things are, before the profile is opened. */
export interface PlatformFolders {
  /** Always the normal data folder: what clients must find without knowing the profile. */
  runtimeDir: string;
  /** Always the normal config folder: the profile marker and the settings-only profile files. */
  baseConfigDir: string;
  configDir: string;
  dataDir: string;
  logDir: string;
  socketPath: string;
  extensionsDir: string;
  tempDir: string;
  /**
   * Root of per-policy sandbox working directories (one leaf per policy id, created at spawn). In
   * the DEFAULT layout it is never equal to, inside, or an ancestor of dataDir/configDir. That is
   * not enforced: an override can nest them (Linux `XDG_CACHE_HOME` equal to `XDG_DATA_HOME`, or a
   * `NIMBUS_CONFIG_DIR` under `~/.cache/nimbus`) and nothing refuses it — a stated bound, see
   * docs/sandbox.md § Per-policy working directories.
   */
  sandboxDir: string;
  /**
   * Set ONLY by the three `create*Paths` resolvers below, when `NIMBUS_DEMO=1` (invariant I41).
   * Everything host-global that must differ for a demo process — the vault factory, the Windows
   * AppContainer boot reap, the env-selected sidecars — branches on this field, never on the env
   * var, so an injected `PlatformPaths` cannot be half-demo.
   */
  demo?: true;
}

export interface PlatformPaths extends PlatformFolders {
  profile: PlatformProfile;
}

/**
 * Test/CI seam for relocating the config directory.
 *
 * Exists because `createDarwinPaths()` reads `homedir()` with no env input at
 * all, so without this an isolated test on macOS would read and write the
 * developer's real config. Only `configDir` moves — `dataDir` deliberately does
 * not, so this cannot silently repoint a live gateway's database. (The socket
 * has its own separate override, `socketPathOverride` below; a single variable
 * moving both would make a test-isolation mistake silently reroute live IPC.)
 *
 * An empty value is ignored rather than treated as a valid path: an unset-but-
 * exported variable is a very common shell accident, and honouring it would send
 * config to the process's working directory.
 */
function configDirOverride(): string | undefined {
  const v = processEnvGet("NIMBUS_CONFIG_DIR");
  return v !== undefined && v.length > 0 ? v : undefined;
}

/**
 * Relocate the IPC endpoint the gateway listens on.
 *
 * The CLI has honoured `NIMBUS_GATEWAY_SOCKET` for far longer than the gateway
 * did (`cli/src/paths.ts` `resolveSocketPath`). While only one side read it the
 * variable was a trap: a user who set it got a CLI dialling a socket the
 * gateway would never bind, so `nimbus start` sat in "Waiting for Gateway IPC"
 * for its full 60s timeout and then failed with the gateway process healthy but
 * unreachable. Both sides now resolve it the same way.
 *
 * Empty is ignored for the same reason as `configDirOverride` — an
 * exported-but-unset variable is a common shell accident, and honouring it here
 * would bind the socket to the process's working directory.
 */
function socketPathOverride(): string | undefined {
  const v = processEnvGet("NIMBUS_GATEWAY_SOCKET");
  return v !== undefined && v.length > 0 ? v : undefined;
}

export function createWindowsFolders(): PlatformFolders {
  const demo = demoModeRequested(processEnvGet);
  const appData = processEnvGet("APPDATA");
  const localAppData = processEnvGet("LOCALAPPDATA");
  if (appData === undefined || appData.length === 0) {
    throw new PlatformInitError(
      "APPDATA is not set. Nimbus requires a standard Windows user profile.",
    );
  }
  if (localAppData === undefined || localAppData.length === 0) {
    throw new PlatformInitError(
      "LOCALAPPDATA is not set. Nimbus requires a standard Windows user profile.",
    );
  }
  const configDir = configDirOverride() ?? join(appData, "Nimbus");
  const dataDir = join(localAppData, "Nimbus", "data");
  const real: PlatformFolders = {
    runtimeDir: dataDir,
    baseConfigDir: configDir,
    configDir,
    dataDir,
    logDir: join(dataDir, "logs"),
    socketPath: socketPathOverride() ?? String.raw`\\.\pipe\nimbus-gateway`,
    extensionsDir: join(localAppData, "Nimbus", "extensions"),
    tempDir: join(tmpdir(), "nimbus"),
    sandboxDir: join(localAppData, "Nimbus", "sandbox"),
  };
  return demo ? deriveDemoPaths(real) : real;
}

export function createDarwinFolders(): PlatformFolders {
  const demo = demoModeRequested(processEnvGet);
  const root = join(homedir(), "Library", "Application Support", "Nimbus");
  const configDir = configDirOverride() ?? root;
  // IPC secrets S5: with TMPDIR unset or empty, a private `/tmp/nimbus-<euid>` folder.
  const socketDir = defaultPosixSocketDir("darwin", processEnvGet, effectiveUid(), tmpdir());
  const real: PlatformFolders = {
    runtimeDir: root,
    baseConfigDir: configDir,
    configDir,
    dataDir: root,
    logDir: join(root, "logs"),
    socketPath: socketPathOverride() ?? join(socketDir, "nimbus-gateway.sock"),
    extensionsDir: join(root, "extensions"),
    tempDir: join(tmpdir(), "nimbus"),
    sandboxDir: join(homedir(), "Library", "Caches", "Nimbus", "sandbox"),
  };
  return demo ? deriveDemoPaths(real) : real;
}

export function createLinuxFolders(): PlatformFolders {
  const demo = demoModeRequested(processEnvGet);
  const home = homedir();
  // An exported-but-empty variable reads as unset: honouring it gave a relative path (IPC secrets S5).
  const configRoot = envNonEmpty(processEnvGet, "XDG_CONFIG_HOME") ?? join(home, ".config");
  const dataRoot = envNonEmpty(processEnvGet, "XDG_DATA_HOME") ?? join(home, ".local", "share");
  const cacheRoot = envNonEmpty(processEnvGet, "XDG_CACHE_HOME") ?? join(home, ".cache");
  // With XDG_RUNTIME_DIR unset or empty, a private `<tmpdir>/nimbus-<euid>` folder (S5).
  const socketDir = defaultPosixSocketDir("linux", processEnvGet, effectiveUid(), tmpdir());
  const configDir = configDirOverride() ?? join(configRoot, "nimbus");
  const dataDir = join(dataRoot, "nimbus");
  const real: PlatformFolders = {
    runtimeDir: dataDir,
    baseConfigDir: configDir,
    configDir,
    dataDir,
    logDir: join(dataDir, "logs"),
    socketPath: socketPathOverride() ?? join(socketDir, "nimbus-gateway.sock"),
    extensionsDir: join(dataDir, "extensions"),
    tempDir: join(tmpdir(), "nimbus"),
    sandboxDir: join(cacheRoot, "nimbus", "sandbox"),
  };
  return demo ? deriveDemoPaths(real) : real;
}

/**
 * Opens the chosen profile: the one place that decides which profile a gateway runs. Throws on an
 * invalid name or a marker that cannot be read; it never falls back to the default profile.
 */
export function openPlatformProfile(folders: PlatformFolders): PlatformPaths {
  const chosen = resolveActiveProfile({ configDir: folders.baseConfigDir });
  return { ...folders, profile: { ...chosen, separate: false } };
}

export function createWindowsPaths(): PlatformPaths {
  return openPlatformProfile(createWindowsFolders());
}

export function createDarwinPaths(): PlatformPaths {
  return openPlatformProfile(createDarwinFolders());
}

export function createLinuxPaths(): PlatformPaths {
  return openPlatformProfile(createLinuxFolders());
}

/**
 * The per-OS folders for the running platform, for a process that has no `PlatformServices` (an
 * isolated gateway role). Any platform Nimbus does not support throws.
 */
export function createPlatformFoldersForCurrentOs(
  platform: NodeJS.Platform = process.platform,
): PlatformFolders {
  switch (platform) {
    case "win32":
      return createWindowsFolders();
    case "darwin":
      return createDarwinFolders();
    case "linux":
      return createLinuxFolders();
    default:
      throw new PlatformInitError(`Unsupported platform: ${platform}`);
  }
}
