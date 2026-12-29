import { orAborted } from "./or-aborted.ts";

function cancelQuietly(source: { cancel(): Promise<void> } | null): void {
  // Not awaited: a peer that stopped sending may never answer the cancel either.
  source?.cancel().catch(() => {});
}

/**
 * The body of `res`, or `null` once it is over `maxBytes`: at once when `Content-Length` says so, else at the
 * first chunk that passes the limit. An announced length that is too small, or no number, is not trusted. The
 * count is of decoded bytes, so a compressed answer is bounded too.
 *
 * Rejects with the signal's reason when it is aborted, because a body that stops coming ignores the signal, and
 * with the stream's own error. A body that is not read to its end is cancelled.
 */
export async function readBodyCapped(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  if (Number(res.headers.get("content-length")) > maxBytes) {
    cancelQuietly(res.body);
    return null;
  }
  if (res.body === null) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let complete = false;
  try {
    for (;;) {
      const read = reader.read();
      const { done, value } = await (signal === undefined ? read : orAborted(read, signal));
      if (done) {
        complete = true;
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) return null;
      chunks.push(value);
    }
  } finally {
    if (!complete) cancelQuietly(reader);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}
