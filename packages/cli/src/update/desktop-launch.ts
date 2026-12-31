import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { posix, win32 } from "node:path";

import { HIDDEN_FLAG, UPDATE_REQUESTED_FLAG } from "./desktop-request.ts";

type Env = Readonly<Record<string, string | undefined>>;

export interface LaunchInput {
  readonly platform: string;
  /** This CLI's real path: it is one of the files in the app's folder or bundle. */
  readonly execPath: string;
  readonly env: Env;
}

/** The command that starts the app, or why it cannot be started from here. */
export type LaunchPlan =
  | { readonly command: string; readonly args: readonly string[]; readonly env: Env }
  | { readonly refusal: string };

export const OPEN_THE_APP = "Open the Nimbus app and use Settings → Updates.";
const APP_BUNDLE = /^(\/.+\.app)\/Contents\/MacOS\/[^/]+$/;

/**
 * The environment the app starts with. It lives on in the tray and starts the gateway, so what was
 * set for one terminal must not stick to it; and the AppImage's `--cli` points `NIMBUS_SIDECAR_DIR`
 * and `NIMBUS_GATEWAY_EXECUTABLE` at the OLD version's copy, which the updated app would then run.
 * Windows variable names have no case, so names are compared without it.
 */
export function appEnvironment(env: Env): Env {
  const dropped = (name: string): boolean => {
    const upper = name.toUpperCase();
    return upper.startsWith("NIMBUS_") || upper === "NODE_OPTIONS" || upper === "BUN_OPTIONS";
  };
  return Object.fromEntries(Object.entries(env).filter(([name]) => !dropped(name)));
}

function isSet(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

function linuxPlan(env: Env, flags: readonly string[]): LaunchPlan {
  const appImage = env["APPIMAGE"];
  if (!isSet(appImage) || !posix.isAbsolute(appImage)) {
    return { refusal: `This command is not running from the Nimbus AppImage. ${OPEN_THE_APP}` };
  }
  if (!isSet(env["DISPLAY"]) && !isSet(env["WAYLAND_DISPLAY"])) {
    return {
      refusal:
        "The Nimbus app installs the update, and it needs a desktop session; this terminal has none. Run this in a terminal on the desktop.",
    };
  }
  return { command: appImage, args: flags, env: appEnvironment(env) };
}

export function launchPlan(input: LaunchInput): LaunchPlan {
  const flags = [HIDDEN_FLAG, UPDATE_REQUESTED_FLAG];
  const env = appEnvironment(input.env);
  if (input.platform === "win32") {
    const folder = win32.dirname(input.execPath);
    return { command: win32.join(folder, "nimbus-desktop.exe"), args: flags, env };
  }
  if (input.platform === "darwin") {
    const bundle = APP_BUNDLE.exec(input.execPath)?.[1];
    if (bundle === undefined) {
      return { refusal: `This command is not inside the Nimbus app. ${OPEN_THE_APP}` };
    }
    // -n: `open` hands no arguments to an app that is already running; a second instance does.
    // -g: the terminal keeps the focus.
    return {
      command: "/usr/bin/open",
      args: ["-g", "-n", "-a", bundle, "--args", ...flags],
      env,
    };
  }
  return linuxPlan(input.env, flags);
}

export function currentLaunchInput(): LaunchInput {
  let execPath = process.execPath;
  try {
    execPath = realpathSync(execPath);
  } catch {
    // Keep the path as given.
  }
  return { platform: process.platform, execPath, env: process.env };
}

export interface StartedApp {
  /** Why the program ended without starting the app; `undefined` while it runs or once it ended well. */
  readonly failure: () => string | undefined;
}

/** Starts the app on its own: it outlives this command and shares none of its streams. */
export function startApp(plan: Extract<LaunchPlan, { command: string }>): StartedApp {
  if (!existsSync(plan.command)) return { failure: () => `${plan.command} does not exist` };
  let failure: string | undefined;
  const child = spawn(plan.command, [...plan.args], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...plan.env },
  });
  child.once("error", (err) => {
    failure = err.message;
  });
  child.once("exit", (code) => {
    if (code !== null && code !== 0) failure = `it ended with code ${code}`;
  });
  child.unref();
  return { failure: () => failure };
}
