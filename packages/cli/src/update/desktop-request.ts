import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * `nimbus update` in a desktop install: the request this CLI leaves for the app, and the progress the
 * app writes back, as files beside `gateway.json`. The app's half is
 * `packages/ui/src-tauri/src/update_request.rs`; `scripts/desktop/update-request-contract.test.ts`
 * holds the names equal. A request names a version and nothing else; the app's own updater decides
 * what may be installed.
 */

/** Only tells a running app to look for the request file. Always passed with `--hidden`. */
export const UPDATE_REQUESTED_FLAG = "--update-requested";
export const HIDDEN_FLAG = "--hidden";
export const REQUEST_FILE = "update-request.json";
export const PROGRESS_PREFIX = "update-progress.";
export const PROGRESS_PHASES = [
  "accepted",
  "downloading",
  "installing",
  "installed",
  "failed",
] as const;
export type ProgressPhase = (typeof PROGRESS_PHASES)[number];

/** The app refuses an older request, so an older file is one nobody will follow. */
const REQUEST_MAX_AGE_MS = 120_000;
const PROGRESS_MAX_BYTES = 4096;

export interface UpdateRequest {
  readonly id: string;
  readonly version: string;
  /** Unix milliseconds. */
  readonly requestedAt: number;
}

export interface UpdateProgress {
  readonly phase: ProgressPhase;
  readonly percent: number | undefined;
  readonly error: string | undefined;
  readonly at: number;
}

export function newRequest(version: string, now: number): UpdateRequest {
  return { id: randomBytes(16).toString("hex"), version, requestedAt: now };
}

function isExisting(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === "EEXIST";
}

/** False when another `nimbus update` asked within the last two minutes and the app has not answered. */
export function writeRequest(dir: string, request: UpdateRequest): boolean {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, REQUEST_FILE);
  const create = (): boolean => {
    try {
      writeFileSync(path, JSON.stringify(request), { flag: "wx", mode: 0o600 });
      return true;
    } catch (err) {
      if (isExisting(err)) return false;
      throw err;
    }
  };
  if (create()) return true;
  const written = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
  if (written !== undefined && request.requestedAt - written < REQUEST_MAX_AGE_MS) return false;
  rmSync(path, { force: true });
  return create();
}

/** Takes the request back. False when it is gone already, because the app took it. */
export function withdrawRequest(dir: string): boolean {
  try {
    rmSync(join(dir, REQUEST_FILE));
    return true;
  } catch {
    return false;
  }
}

function progressPath(dir: string, id: string): string {
  return join(dir, `${PROGRESS_PREFIX}${id}.json`);
}

/** The file's text, never past 4 KiB; `undefined` while it is missing or being replaced. */
function readSmall(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return undefined;
  }
  try {
    const buffer = Buffer.alloc(PROGRESS_MAX_BYTES);
    return buffer.toString("utf8", 0, readSync(fd, buffer, 0, PROGRESS_MAX_BYTES, 0));
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function isPhase(value: unknown): value is ProgressPhase {
  return PROGRESS_PHASES.some((p) => p === value);
}

export function parseProgress(text: string, id: string): UpdateProgress | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const p = raw as Record<string, unknown>;
  if (p["id"] !== id || !isPhase(p["phase"]) || typeof p["at"] !== "number") return undefined;
  return {
    phase: p["phase"],
    percent: typeof p["percent"] === "number" ? p["percent"] : undefined,
    error: typeof p["error"] === "string" ? p["error"] : undefined,
    at: p["at"],
  };
}

export function readProgress(dir: string, id: string): UpdateProgress | undefined {
  const text = readSmall(progressPath(dir, id));
  return text === undefined ? undefined : parseProgress(text, id);
}

export function removeProgress(dir: string, id: string): void {
  try {
    rmSync(progressPath(dir, id), { force: true });
  } catch {
    // The app deletes what is left behind after a day.
  }
}
