/**
 * `nimbus desktop` — open the installed Nimbus desktop app (Phase 9 slice 5c-1).
 *
 * The app is found on disk, never through a shell or PATH: first beside this CLI (the desktop
 * bundle ships the CLI next to the app's own executable), then at the platform's install location.
 * A running app is not started twice: its single-instance guard brings the open window forward.
 * With no app installed the command says so and exits 1; it never downloads or installs anything.
 */
import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import type { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { posix as pathPosix, win32 as pathWin32 } from "node:path";

/** The app's executable name (`nimbus-desktop`, the Tauri crate's binary name). */
const APP_BINARY = "nimbus-desktop";

export interface DesktopHost {
  readonly platform: NodeJS.Platform;
  readonly execPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly exists: (path: string) => boolean;
  readonly spawn: typeof nodeSpawn;
}

function liveHost(): DesktopHost {
  return {
    platform: process.platform,
    execPath: process.execPath,
    env: process.env,
    exists: existsSync,
    spawn: nodeSpawn,
  };
}

/** How to start the app: the program and its arguments. */
export interface DesktopLaunch {
  readonly command: string;
  readonly args: readonly string[];
}

function windowsLaunch(host: DesktopHost): DesktopLaunch | null {
  const candidates = [pathWin32.join(pathWin32.dirname(host.execPath), `${APP_BINARY}.exe`)];
  const local = host.env["LOCALAPPDATA"];
  if (local !== undefined && local !== "") {
    candidates.push(pathWin32.join(local, "Programs", "Nimbus", `${APP_BINARY}.exe`));
  }
  const found = candidates.find((p) => host.exists(p));
  return found === undefined ? null : { command: found, args: [] };
}

/** `…/Nimbus.app/Contents/MacOS/nimbus` → `…/Nimbus.app`, when this CLI is inside a bundle. */
function enclosingApp(execPath: string): string | null {
  const macos = pathPosix.dirname(execPath);
  const app = pathPosix.dirname(pathPosix.dirname(macos));
  return pathPosix.basename(macos) === "MacOS" && app.endsWith(".app") ? app : null;
}

function macLaunch(host: DesktopHost): DesktopLaunch | null {
  const candidates = [enclosingApp(host.execPath), "/Applications/Nimbus.app"];
  const found = candidates.find(
    (app) => app !== null && host.exists(pathPosix.join(app, "Contents", "MacOS", APP_BINARY)),
  );
  // `open` hands the bundle to Launch Services, which brings a running app forward.
  return found === undefined || found === null ? null : { command: "/usr/bin/open", args: [found] };
}

function linuxLaunch(host: DesktopHost): DesktopLaunch | null {
  // An AppImage runs its own AppRun; the mounted binary alone lacks its environment.
  const appImage = host.env["APPIMAGE"];
  if (appImage !== undefined && appImage !== "" && host.exists(appImage)) {
    return { command: appImage, args: [] };
  }
  const candidates = [
    pathPosix.join(pathPosix.dirname(host.execPath), APP_BINARY),
    `/usr/bin/${APP_BINARY}`,
  ];
  const found = candidates.find((p) => host.exists(p));
  return found === undefined ? null : { command: found, args: [] };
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

/** Starts the app detached; resolves once it has started, rejects if it could not. */
function launch(host: DesktopHost, l: DesktopLaunch): Promise<void> {
  return new Promise((resolve, reject) => {
    const opts: SpawnOptions = { detached: true, stdio: "ignore" };
    const child = host.spawn(l.command, [...l.args], opts);
    const events = child as unknown as EventEmitter;
    events.once("error", (err: Error) => reject(err));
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
