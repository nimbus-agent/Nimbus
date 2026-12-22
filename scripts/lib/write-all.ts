/**
 * Writes to a standard stream and returns only once the operating system has taken every byte, so
 * `process.exit` right after it loses nothing.
 *
 * `process.stdout.write` does not give that: on a pipe (Linux and macOS CI) Bun keeps what the pipe
 * cannot take yet in a buffer that `process.exit` discards, and neither the write callback nor
 * `writableLength` says when it is empty. Touching `process.stdout` also makes the pipe
 * non-blocking, after which `console.log` drops what does not fit. A script that uses this writes
 * all of its standard output through it and never touches `process.stdout`.
 */

import { writeSync } from "node:fs";

/** `fs.writeSync`, narrowed to what is used here; a test stands in for a full pipe. */
export type WriteSome = (fd: number, bytes: Uint8Array, offset: number, length: number) => number;

/** How long to wait for the reader before trying a full non-blocking pipe again. */
const RETRY_MS = 5;

export function writeAll(
  data: string | Uint8Array,
  fd = 1,
  write: WriteSome = writeSync,
  wait: (ms: number) => void = Bun.sleepSync,
): void {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let offset = 0;
  while (offset < bytes.byteLength) {
    try {
      offset += write(fd, bytes, offset, bytes.byteLength - offset);
    } catch (err) {
      if ((err as { code?: unknown }).code !== "EAGAIN") throw err;
      wait(RETRY_MS);
    }
  }
}
