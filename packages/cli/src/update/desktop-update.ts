import { stripControlChars } from "../lib/strip-control-chars.ts";
import type { LaunchPlan, StartedApp } from "./desktop-launch.ts";
import { OPEN_THE_APP } from "./desktop-launch.ts";
import {
  newRequest,
  readProgress,
  removeProgress,
  type UpdateProgress,
  withdrawRequest,
  writeRequest,
} from "./desktop-request.ts";
import {
  compareVersions,
  downloadLatestReleaseFile,
  type ReleaseSource,
} from "./release-download.ts";

/**
 * Owner ruling 2026-12-31: in a desktop install `nimbus update` updates the app, the gateway and
 * this command, which are one package. The terminal asks; the app installs, with the updater behind
 * its own Install button. No gateway is involved, so it works while none runs.
 */

/** What the app's updater reads; here only the version in it is used, and only to show it. */
const MANIFEST = "desktop-latest.json";
/** As the app's `valid_version`: a stable release, no leading zeros. */
const RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const POLL_MS = 250;
/** A cold start of the app, its gateway's start included. */
const ACCEPT_WAIT_MS = 90_000;
/** The app writes a sign of life every 5 s while it works. */
const SILENCE_MS = 60_000;
/** The signs of life go on while an install hangs, so the install has its own end. */
const INSTALL_WAIT_MS = 600_000;

export const EXIT_FAILED = 1;
/** `--check` answers 1 for "a newer release exists", so an unreadable release needs its own code. */
export const EXIT_CHECK_FAILED = 2;
const EXIT_INTERRUPTED = 130;

export interface DesktopUpdateDeps {
  readonly platform: string;
  readonly currentVersion: string;
  readonly source: ReleaseSource;
  /** The folder of `gateway.json`. */
  readonly dir: string;
  readonly plan: () => LaunchPlan;
  readonly start: (plan: Extract<LaunchPlan, { command: string }>) => StartedApp;
  readonly confirm: () => Promise<boolean>;
  readonly log: (line: string) => void;
  /** Redraws one line at a terminal; does nothing elsewhere. */
  readonly status: (line: string) => void;
  /** True once the owner pressed Ctrl+C. */
  readonly interrupted: () => boolean;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export async function latestDesktopVersion(source: ReleaseSource): Promise<string> {
  const text = new TextDecoder().decode(await downloadLatestReleaseFile(source, MANIFEST));
  const manifest: unknown = JSON.parse(text);
  const version =
    typeof manifest === "object" && manifest !== null
      ? (manifest as Record<string, unknown>)["version"]
      : undefined;
  if (typeof version !== "string" || !RELEASE_VERSION.test(version)) {
    throw new Error(`${MANIFEST} names no release version`);
  }
  return version;
}

type Offer = { readonly latest: string; readonly newer: boolean };

async function readOffer(deps: DesktopUpdateDeps): Promise<Offer | undefined> {
  let latest: string;
  try {
    latest = await latestDesktopVersion(deps.source);
  } catch (err) {
    const why = stripControlChars(err instanceof Error ? err.message : String(err));
    deps.log(`Could not read the newest version: ${why}`);
    return undefined;
  }
  deps.log(`current: ${deps.currentVersion}`);
  deps.log(`latest:  ${latest}`);
  return { latest, newer: compareVersions(deps.currentVersion, latest) < 0 };
}

/** `nimbus update --check`: 1 when a newer release exists, 0 when not, 2 when it cannot tell. */
export async function runDesktopCheck(deps: DesktopUpdateDeps): Promise<number> {
  const offer = await readOffer(deps);
  if (offer === undefined) return EXIT_CHECK_FAILED;
  return offer.newer ? 1 : 0;
}

export async function runDesktopUpdate(deps: DesktopUpdateDeps): Promise<number> {
  const offer = await readOffer(deps);
  if (offer === undefined) return EXIT_FAILED;
  if (!offer.newer) {
    deps.log("Nimbus is up to date.");
    return 0;
  }
  const plan = deps.plan();
  if ("refusal" in plan) {
    deps.log(plan.refusal);
    return EXIT_FAILED;
  }
  deps.log("This updates the Nimbus app, the gateway and this command. The app restarts.");
  if (!(await deps.confirm())) {
    deps.log("Aborted.");
    return 0;
  }
  const request = newRequest(offer.latest, deps.now());
  if (!writeRequest(deps.dir, request)) {
    deps.log("Another `nimbus update` has just asked the Nimbus app; wait for it to finish.");
    return EXIT_FAILED;
  }
  deps.log(`Asking the Nimbus app to install ${offer.latest}…`);
  try {
    return await follow(deps, deps.start(plan), request.id, offer.latest);
  } finally {
    removeProgress(deps.dir, request.id);
  }
}

/** Waits for the app and says what it reports. */
async function follow(
  deps: DesktopUpdateDeps,
  app: StartedApp,
  id: string,
  version: string,
): Promise<number> {
  let last: UpdateProgress | undefined;
  let heardAt = deps.now();
  let installingAt: number | undefined;
  for (;;) {
    const next = readProgress(deps.dir, id);
    // The phase too: a refusal can follow `accepted` within the same millisecond.
    if (next !== undefined && (next.at !== last?.at || next.phase !== last.phase)) {
      last = next;
      heardAt = deps.now();
      if (next.phase === "installing") installingAt ??= heardAt;
      const done = report(deps, next, version);
      if (done !== undefined) return done;
    }
    const hung = installingAt !== undefined && deps.now() - installingAt >= INSTALL_WAIT_MS;
    const silentMs = hung ? SILENCE_MS : deps.now() - heardAt;
    const ended = endOfWait(deps, app, last !== undefined, silentMs);
    if (ended !== undefined) return ended;
    await deps.sleep(POLL_MS);
  }
}

/** Says one report; an exit code when nothing more is to be waited for. */
function report(deps: DesktopUpdateDeps, p: UpdateProgress, version: string): number | undefined {
  switch (p.phase) {
    case "accepted":
      return undefined;
    case "downloading":
      deps.status(p.percent === undefined ? "Downloading…" : `Downloading… ${p.percent}%`);
      return undefined;
    case "installing":
      // On Windows this command is one of the files being replaced, so it must end now.
      if (deps.platform !== "win32") {
        deps.status(`Installing ${version}…`);
        return undefined;
      }
      deps.log(
        // A nimbus.exe that runs while it is being replaced makes the installer stop and ask.
        `Installing ${version}. The Nimbus app opens again in the tray when it is done; wait for that before you run \`nimbus\` again.`,
      );
      return 0;
    case "installed":
      deps.log(`Updated to ${version}. The Nimbus app is starting again.`);
      return 0;
    case "failed":
      deps.log(`The update failed: ${stripControlChars(p.error ?? "no reason given")}`);
      return EXIT_FAILED;
  }
}

/** Why the wait is over without a final report, or `undefined` to go on waiting. */
function endOfWait(
  deps: DesktopUpdateDeps,
  app: StartedApp,
  accepted: boolean,
  silentMs: number,
): number | undefined {
  if (deps.interrupted()) {
    // Before the app took the request it can still be taken back.
    const cancelled = !accepted && withdrawRequest(deps.dir);
    deps.log(cancelled ? "Cancelled." : "Stopped waiting; the Nimbus app goes on with the update.");
    return EXIT_INTERRUPTED;
  }
  if (accepted) {
    if (silentMs < SILENCE_MS) return undefined;
    deps.log("The Nimbus app does not finish. Look at Settings → Updates in the app.");
    return EXIT_FAILED;
  }
  const failure = app.failure();
  if (failure === undefined && silentMs < ACCEPT_WAIT_MS) return undefined;
  // Taken back, so that the app does not install it later, when nobody expects it.
  withdrawRequest(deps.dir);
  deps.log(
    failure === undefined
      ? `The Nimbus app did not answer. ${OPEN_THE_APP}`
      : `The Nimbus app could not be started: ${failure}. ${OPEN_THE_APP}`,
  );
  return EXIT_FAILED;
}
