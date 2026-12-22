/** What a before-read may hand back beside its preview: the captured values and a failure's reason. */

import { isPlainObject } from "../../connectors/connector-writes/preview.ts";
import type { BeforeStateReader } from "../../connectors/connector-writes/types.ts";
import type { Replies } from "../before-state-guard.ts";

/**
 * The fixed reason for a failed read. A tool the dispatcher cannot find (the connector is not
 * configured, or its server lists no such tool) is `not configured`; anything else is `failed`.
 */
export function classifyBeforeStateError(err: unknown): "not configured" | "failed" {
  const msg = err instanceof Error ? err.message : "";
  return msg === "Tool not found" ? "not configured" : "failed";
}

/** The longest captured value (the store caps the whole record far below the table's own limit). */
export const CAPTURE_VALUE_MAX = 512;

/**
 * The reader's capture when it is exactly its declared keys, each a non-empty string of at most
 * {@link CAPTURE_VALUE_MAX} characters, else `undefined` (nothing is reported: an undo of this action is then
 * refused for want of a recorded before-state). A throwing `pick` captures nothing and never fails the read.
 */
export function validCapture(
  reader: BeforeStateReader,
  replies: Replies,
): Readonly<Record<string, string>> | undefined {
  const spec = reader.captures;
  if (spec === undefined) return undefined;
  let raw: unknown;
  try {
    raw = spec.pick(replies.reply, replies.picked, replies.alsoReply);
  } catch {
    return undefined;
  }
  if (!isPlainObject(raw)) return undefined;
  const keys = Object.keys(raw);
  if (keys.length !== spec.keys.length || !spec.keys.every((k) => keys.includes(k))) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const k of spec.keys) {
    const v = raw[k];
    if (typeof v !== "string" || v === "" || v.length > CAPTURE_VALUE_MAX) return undefined;
    out[k] = v;
  }
  return Object.freeze(out);
}
