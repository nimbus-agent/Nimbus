/** Bounded reading of an input file that someone else produced. */

import { closeSync, openSync, readSync } from "node:fs";

/** How much is read at a time. */
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * At most `max` bytes of the file at `path`, however large the file is, read through one
 * descriptor in chunks so the memory held is what the file holds (up to `max`), never `max` up
 * front.
 */
export function readAtMost(path: string, max: number): Uint8Array {
  const fd = openSync(path, "r");
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < max) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, max - total));
      const got = readSync(fd, chunk, 0, chunk.length, null);
      if (got === 0) break;
      chunks.push(chunk.subarray(0, got));
      total += got;
    }
    return new Uint8Array(Buffer.concat(chunks, total));
  } finally {
    closeSync(fd);
  }
}
