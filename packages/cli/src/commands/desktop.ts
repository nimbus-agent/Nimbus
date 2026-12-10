/**
 * `nimbus desktop` — open the installed Nimbus desktop app (Phase 9 slice 5c-1).
 *
 * The app is found on disk, never through a shell or PATH, and only at absolute paths: first
 * beside this CLI (the desktop bundle ships the CLI next to the app's own executable; an AppImage's
 * CLI runs from its cache copy, so it starts the AppImage named by `$APPIMAGE`), then at the
 * platform's install locations. A running app is not started twice: its single-instance guard (or,
 * on macOS, Launch Services) brings the open window forward. With no app installed the command says
 * so and exits 1; it never downloads or installs anything.
 */
import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import type { EventEmitter } from "node:events";
import { realpathSync, statSync } from "node:fs";
import { posix as pathPosix, win32 as pathWin32 } from "node:path";

/** The app's executable name (`nimbus-desktop`, the Tauri crate's binary name). */
const APP_BINARY = "nimbus-desktop";
/** macOS's launcher: hands a bundle to Launch Services and exits. */
const MAC_OPEN = "/usr/bin/open";

export interface DesktopHost {
  readonly platform: NodeJS.Platform;
  /** This CLI's executable, links resolved (`~/.local/bin/nimbus` → the app's copy). */
  readonly execPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Whether `path` is a regular file (a folder, or nothing, is not). */
  readonly isFile: (path: string) => boolean;
  readonly spawn: typeof nodeSpawn;
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function realExecPath(): string {
  try {
    return realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
}

function liveHost(): DesktopHost {
  return {
    platform: process.platform,
    execPath: realExecPath(),
    env: process.env,
    isFile: isRegularFile,
    spawn: nodeSpawn,
  };
}

/** How to start the app: the program, its arguments, and whether to wait for it to exit. */
export interface DesktopLaunch {
  readonly command: string;
  readonly args: readonly string[];
  /** `open` exits once Launch Services has the app; its exit code is the launch's result. */
  readonly waitForExit: boolean;
}

function direct(command: string): DesktopLaunch {
  return { command, args: [], waitForExit: false };
}

/** An environment value that is an absolute path for `pathMod`, else undefined. */
function absoluteEnv(
  host: DesktopHost,
  key: string,
  pathMod: typeof pathPosix | typeof pathWin32,
): string | undefined {
  const v = host.env[key];
  return v !== undefined && v !== "" && pathMod.isAbsolute(v) ? v : undefined;
}

function windowsLaunch(host: DesktopHost): DesktopLaunch | null {
  const candidates = [pathWin32.join(pathWin32.dirname(host.execPath), `${APP_BINARY}.exe`)];
  const local = absoluteEnv(host, "LOCALAPPDATA", pathWin32);
  if (local !== undefined) {
    candidates.push(pathWin32.join(local, "Programs", "Nimbus", `${APP_BINARY}.exe`));
  }
  const found = candidates.find((p) => pathWin32.isAbsolute(p) && host.isFile(p));
  return found === undefined ? null : direct(found);
}

/** `…/Nimbus.app/Contents/MacOS/nimbus` → `…/Nimbus.app`, when this CLI is inside a bundle. */
function enclosingApp(execPath: string): string | null {
  const macos = pathPosix.dirname(execPath);
  const contents = pathPosix.dirname(macos);
  const app = pathPosix.dirname(contents);
  return pathPosix.basename(macos) === "MacOS" &&
    pathPosix.basename(contents) === "Contents" &&
    app.endsWith(".app")
    ? app
    : null;
}

function macLaunch(host: DesktopHost): DesktopLaunch | null {
  const candidates: Array<string | null> = [
    enclosingApp(host.execPath),
    "/Applications/Nimbus.app",
  ];
  const home = absoluteEnv(host, "HOME", pathPosix);
  if (home !== undefined) candidates.push(pathPosix.join(home, "Applications", "Nimbus.app"));
  const found = candidates.find(
    (app): app is string =>
      app !== null &&
      pathPosix.isAbsolute(app) &&
      host.isFile(pathPosix.join(app, "Contents", "MacOS", APP_BINARY)),
  );
  return found === undefined ? null : { command: MAC_OPEN, args: [found], waitForExit: true };
}

/** `$XDG_CACHE_HOME` when absolute, else `$HOME/.cache` (as the app's `appimage_cli.rs`). */
function appImageCopies(host: DesktopHost): string | undefined {
  const xdg = absoluteEnv(host, "XDG_CACHE_HOME", pathPosix);
  const home = absoluteEnv(host, "HOME", pathPosix);
  const root = xdg ?? (home === undefined ? undefined : pathPosix.join(home, ".cache"));
  return root === undefined ? undefined : pathPosix.join(root, "nimbus", "desktop-appimage");
}

/**
 * The AppImage this CLI came from: `$APPIMAGE`, honoured only when this CLI runs from the app's
 * cache copy (`<cache>/nimbus/desktop-appimage/<id>/`). Any other process can have `$APPIMAGE`
 * set (a terminal or editor that is itself an AppImage), and that file is not Nimbus.
 */
function ownAppImage(host: DesktopHost): string | undefined {
  const appImage = absoluteEnv(host, "APPIMAGE", pathPosix);
  const copies = appImageCopies(host);
  if (appImage === undefined || copies === undefined) return undefined;
  if (!host.execPath.startsWith(`${copies}/`)) return undefined;
  return host.isFile(appImage) ? appImage : undefined;
}

function linuxLaunch(host: DesktopHost): DesktopLaunch | null {
  const appImage = ownAppImage(host);
  if (appImage !== undefined) return direct(appImage);
  const candidates = [
    pathPosix.join(pathPosix.dirname(host.execPath), APP_BINARY),
    `/usr/bin/${APP_BINARY}`,
  ];
  const found = candidates.find((p) => pathPosix.isAbsolute(p) && host.isFile(p));
  return found === undefined ? null : direct(found);
}

/** The installed app's launch, or `null` when no desktop app is installed. */
export function desktopLaunchFor(host: DesktopHost): DesktopLaunch | null {
  if (host.platform === "win32") return windowsLaunch(host);
  if (host.platform === "darwin") return macLaunch(host);
  return linuxLaunch(host);
}

export const NO_DESKTOP_APP =
  "No Nimbus desktop app is installed. Download it from https://github.com/nimbus-agent/Nimbus/releases (the nimbus-desktop-* assets).";

const USAGE =
  "Usage: nimbus desktop\n\nOpen the installed Nimbus desktop app (or bring it forward).";

/**
 * Starts the app detached. Resolves once it has started (or, for `open`, once `open` exited 0);
 * rejects if it could not. No `windowsHide`: the app is a GUI-subsystem program (no console to
 * hide), and the flag would hide its first window too.
 */
function launch(host: DesktopHost, l: DesktopLaunch): Promise<void> {
  return new Promise((resolve, reject) => {
    const opts: SpawnOptions = { detached: true, stdio: "ignore" };
    const child = host.spawn(l.command, [...l.args], opts);
    const events = child as unknown as EventEmitter;
    events.once("error", (err: Error) => reject(err));
    if (l.waitForExit) {
      events.once("close", (code: number | null) =>
        code === 0 ? resolve() : reject(new Error(`${l.command} exited with code ${String(code)}`)),
      );
      return;
    }
    events.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

export async function runDesktop(argv: string[], host: DesktopHost = liveHost()): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return;
  }
  if (argv.length > 0) {
    console.error(`Unknown argument: ${argv[0]}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  const l = desktopLaunchFor(host);
  if (l === null) {
    console.error(NO_DESKTOP_APP);
    process.exitCode = 1;
    return;
  }
  try {
    await launch(host, l);
  } catch (err) {
    console.error(
      `Could not open the Nimbus desktop app: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 1;
    return;
  }
  console.log("Opened the Nimbus desktop app.");
}
