/** Starting the browser process and opening its DevTools socket, with the seams tests replace. */

import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import type { CdpSocket } from "../cdp-session.ts";

/**
 * The browser lane driver — raw CDP over a WebSocket.
 *
 * **This directory is the only place in the repo permitted to open a browser-automation channel**
 * (static rule D26(b)). Confining `performActuation` alone (D26(a)) does not carry invariant I35: a
 * new file could open its own CDP socket and dispatch `Input.dispatchMouseEvent` directly, reaching
 * the host without passing the gate's envelope check, structural classification, consent round-trip
 * or audit append. Same gap D22(d) closes for the agent emitters.
 *
 * What confines the browser this file launches, since it is NOT spawned through `SandboxRunner`
 * (see `CuBrowserLaunchPolicy` in `cu-types.ts` for the three PAL reasons it cannot be):
 *
 *  1. **Chromium's own multi-process sandbox**, intact. `browser-launch.ts`'s
 *     `assertBrowserLaunchPolicy` refuses, BEFORE consent, any argv carrying `--no-sandbox` or its
 *     siblings, so the renderers that parse attacker-controlled markup keep the strongest boundary
 *     available on each platform.
 *  2. **A Nimbus-owned profile directory**, asserted absolute and matched against the single
 *     `--user-data-dir` in the argv. No shared cookies, no shared history, no access to the owner's
 *     real browser profile (spec § 3.5).
 *  3. **The § 3.5.1 CDP request policy**, applied to EVERY request before it is allowed to proceed,
 *     through the ledgering decorator below.
 *  4. **Headless, with downloads denied at the browser level** — nothing this lane does can put a
 *     file on disk or a window on the owner's desktop.
 */

/** Injected process/transport seams, so the lane is drivable in tests without a real browser. */
export interface BrowserLaneRuntime {
  readonly spawnBrowser: (cmd: string, argv: readonly string[]) => ChildProcess;
  readonly connect: (url: string) => CdpSocket;
  readonly ensureProfileDir: (dir: string) => void;
  /** How long to wait for Chromium to print its DevTools endpoint on stderr. */
  readonly launchTimeoutMs: number;
}

export const DEFAULT_LAUNCH_TIMEOUT_MS = 30_000;

export const defaultBrowserLaneRuntime: BrowserLaneRuntime = {
  spawnBrowser: (cmd, argv) =>
    // `windowsHide` hides the console Windows would otherwise allocate for this child of the
    // console-less Gateway. It does NOT hide the browser: the lane launches headless, and the
    // flag governs console allocation, not a GUI window. It changes nothing about the launch
    // policy asserted by `assertBrowserLaunchPolicy` (I35).
    spawn(cmd, [...argv], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }),
  connect: (url) => new WebSocket(url) as unknown as CdpSocket,
  ensureProfileDir: (dir) => {
    // Created AFTER consent, never before: making a directory for a session the owner may deny is
    // a side effect of asking the question, and the profile lock it implies would outlive the
    // refusal.
    mkdirSync(dir, { recursive: true });
  },
  launchTimeoutMs: DEFAULT_LAUNCH_TIMEOUT_MS,
};

/** Chromium prints exactly this line on stderr once its DevTools endpoint is listening. */
const DEVTOOLS_LINE = /^DevTools listening on (ws:\/\/\S+)\s*$/m;

/**
 * Trailing window of Chromium's stderr kept while scanning for the DevTools banner.
 *
 * The banner is one line and arrives within the first few hundred bytes, so a window this size
 * cannot lose it even if it is split across chunks (which it is — observed during bring-up).
 */
const STDERR_SCAN_MAX_CHARS = 64_000;

export function waitForDevToolsUrl(child: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let stderr = "";
    let settled = false;
    const onStderr = (chunk: Buffer | string): void => {
      // Bounded: Chromium writes to stderr for its whole life (GPU warnings, DevTools chatter), and
      // this handler stays attached until the banner arrives. Without a cap, a browser that never
      // prints the line — or, before the detach below, one that ran for hours after printing it —
      // accumulates every byte of that into one string. The banner is in the first few hundred
      // bytes, so keeping a trailing window loses nothing and bounds the buffer.
      stderr = (stderr + (typeof chunk === "string" ? chunk : chunk.toString("utf8"))).slice(
        -STDERR_SCAN_MAX_CHARS,
      );
      const m = DEVTOOLS_LINE.exec(stderr);
      const url = m?.[1];
      if (url !== undefined) finish(() => resolve(url));
    };
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // DETACH. This handler exists only to find the DevTools banner; leaving it attached would
      // keep appending Chromium's lifetime stderr to a string nothing reads again.
      child.stderr?.off("data", onStderr);
      fn();
    };
    const timer = setTimeout(() => {
      finish(() =>
        reject(
          new Error(
            `browser did not report a DevTools endpoint within ${timeoutMs}ms; stderr: ${stderr.slice(0, 2000)}`,
          ),
        ),
      );
    }, timeoutMs);

    child.stderr?.on("data", onStderr);
    child.once("error", (e) => {
      finish(() => reject(e));
    });
    child.once("exit", (code) => {
      // A browser that exits before printing its endpoint AND writes nothing to stderr is almost
      // always Chromium's singleton lock. `[computer_use] browser_profile_dir` is ONE directory
      // shared by every session (spec § 9, so a login survives across them), so a second CONCURRENT
      // session finds the profile held and exits immediately and silently — verified against a real
      // Chrome: exit code 21, empty stderr. The bare code tells an operator nothing, so the likely
      // cause is named. It stays a HINT rather than a claim: Chromium's exit codes are not stable
      // across versions, and other failures reach here the same way.
      const hint =
        stderr.trim() === ""
          ? " and wrote nothing to stderr — most often another computer-use session already holds" +
            " the shared browser profile directory, and only one browser-lane session can run at a time"
          : `; stderr: ${stderr.slice(0, 2000)}`;
      finish(() =>
        reject(
          new Error(
            `browser exited with code ${String(code)} before reporting a DevTools endpoint${hint}`,
          ),
        ),
      );
    });
  });
}

export function openSocket(
  runtime: BrowserLaneRuntime,
  url: string,
  timeoutMs: number,
): Promise<CdpSocket> {
  return new Promise<CdpSocket>((resolve, reject) => {
    const socket = runtime.connect(url);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`timed out connecting to the browser's CDP endpoint after ${timeoutMs}ms`));
    }, timeoutMs);
    socket.addEventListener("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("failed to connect to the browser's CDP endpoint"));
    });
  });
}
