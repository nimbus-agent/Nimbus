import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

/*
 * The gateway's side of the `__nimbus-handshake` role's reason file: where a spawn's role is told
 * to write its refusal token, and the one read of it. The directory is the gateway's own
 * (`<dataDir>/extension-handshake`, a sibling of the observation directory), never under the sandbox
 * directory and in no grant, so the confined extension cannot write a reason of its own; the role
 * runs outside the sandbox and writes there itself.
 */

/**
 * A fresh reason path for one spawn of `serviceId`: `<dir>/<serviceId>.<ms>.<8 hex>`, unique per
 * spawn so a stale file from an earlier run is never read as this one's. Creates `dir` owner-only
 * if it is missing (the role also creates the parent, but the gateway owns the directory).
 */
export function handshakeReasonFileFor(dir: string, serviceId: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, `${serviceId}.${String(Date.now())}.${randomUUID().slice(0, 8)}`);
}

/**
 * Reads the refusal token the role wrote at `path`, deletes the file, and returns the token, or
 * `undefined` when there is no file (the role did not refuse) or it holds nothing. Never throws: a
 * failure to read is "no reason", and the caller falls back to the generic start failure.
 */
export function readHandshakeReason(path: string): string | undefined {
  let text: string | undefined;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    text = undefined;
  }
  removeHandshakeReason(path);
  const token = text?.trim();
  return token === undefined || token === "" ? undefined : token;
}

/** Best effort: the reason file of an abandoned or finished spawn is deleted, never left behind. */
export function removeHandshakeReason(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Not a file we can remove (a directory planted at the path): nothing to read from it either.
  }
}
