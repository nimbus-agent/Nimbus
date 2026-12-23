import { closeSync } from "node:fs";

import { processEnvDelete, processEnvGet } from "../../platform/env-access.ts";
import { PlatformInitError } from "../../platform/errors.ts";
import { PASSPHRASE_FD_ENV } from "../../platform/sandbox/sandbox-policy.ts";

/**
 * `nimbus start` hands the passphrase over on this descriptor. The number is no secret; the
 * passphrase itself is never in argv, the environment, a log or a config file (I71).
 */
const PASSPHRASE_FD = 3;

export const MAX_PASSPHRASE_BYTES = 1024;
const MIN_PASSPHRASE_CHARS = 12;
const READ_TIMEOUT_MS = 10_000;

/**
 * The variable's value, removed from the environment. Called first on every start, whatever store is
 * configured, so no child ever inherits it. Never throws: only a passphrase store needs a value.
 */
export function takePassphraseFd(): string | undefined {
  const raw = processEnvGet(PASSPHRASE_FD_ENV);
  processEnvDelete(PASSPHRASE_FD_ENV);
  return raw;
}

function refuse(why: string): never {
  throw new PlatformInitError(`Nimbus did not get the vault's passphrase: ${why}.`);
}

async function readCapped(fd: number, maxBytes: number, timeoutMs: number): Promise<Uint8Array> {
  const reader = Bun.file(fd).stream().getReader();
  const buf = new Uint8Array(maxBytes);
  let used = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((done) => {
    timer = setTimeout(() => done("late"), timeoutMs);
  });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), late]);
      if (next === "late") refuse("the program that starts the gateway did not finish sending it");
      if (next.done) return buf.slice(0, used);
      const chunk = next.value;
      const fits = used + chunk.length <= maxBytes;
      if (fits) buf.set(chunk, used);
      used += chunk.length;
      chunk.fill(0);
      if (!fits) refuse("it is too long");
    }
  } finally {
    clearTimeout(timer);
    buf.fill(0);
    // Not awaited: with no end in sight a cancel can wait as long as the read did.
    void reader.cancel().catch(() => undefined);
  }
}

/** Reads `fd` to its end and closes it, whatever happens. The gateway's `fd` is always 3. */
export async function readSecretFrom(
  fd: number,
  maxBytes: number,
  timeoutMs: number = READ_TIMEOUT_MS,
): Promise<Uint8Array> {
  let secret: Uint8Array;
  try {
    secret = await readCapped(fd, maxBytes, timeoutMs);
  } catch (e) {
    if (e instanceof PlatformInitError) throw e;
    refuse("it could not be read");
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Already closed with its stream.
    }
  }
  if (secret.length === 0) refuse("nothing was sent");
  return secret;
}

/** Reads what was handed over, and closes the descriptor before any child can start. */
export async function readHandedSecret(
  rawFd: string | undefined,
  maxBytes: number = MAX_PASSPHRASE_BYTES,
): Promise<Uint8Array> {
  if (rawFd === undefined) {
    refuse("run `nimbus start` in a terminal, which asks for it");
  }
  if (rawFd !== String(PASSPHRASE_FD)) refuse("it was not handed over the way Nimbus does it");
  return readSecretFrom(PASSPHRASE_FD, maxBytes);
}

/** Old and new, sent with one NUL byte between them. A passphrase cannot hold that byte. */
export function splitOldAndNew(both: Uint8Array): { old: Uint8Array; next: Uint8Array } {
  const at = both.indexOf(0);
  const old = both.slice(0, Math.max(at, 0));
  const next = both.slice(at + 1);
  both.fill(0);
  const sizeOk = (b: Uint8Array): boolean => b.length > 0 && b.length <= MAX_PASSPHRASE_BYTES;
  if (at === -1 || next.includes(0) || !sizeOk(old) || !sizeOk(next)) {
    old.fill(0);
    next.fill(0);
    refuse("the old and the new one were not both sent");
  }
  return { old, next };
}

/** Why a NEW passphrase is not accepted, or null. It is used exactly as typed, spaces included. */
export function newPassphraseProblem(bytes: Uint8Array): string | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return "it is not text";
  }
  if (/\p{Cc}/u.test(text)) return "it holds a control character";
  if (text.trim() === "" || [...text].length < MIN_PASSPHRASE_CHARS) {
    return `it needs at least ${String(MIN_PASSPHRASE_CHARS)} characters`;
  }
  return null;
}

export function assertNewPassphrase(bytes: Uint8Array): void {
  const why = newPassphraseProblem(bytes);
  if (why !== null) throw new PlatformInitError(`That passphrase cannot be used: ${why}.`);
}
