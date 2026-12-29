/** What the prepare step reads out of a reply: the bound values and the facts the owner is shown. */

import { sanitisePreviewText } from "../../connectors/connector-writes/preview.ts";
import {
  BEFORE_STATE_MAX_FIELDS,
  type BeforeStateField,
  type BoundWrite,
} from "../../connectors/connector-writes/types.ts";
import { isPlainObject } from "../../util/json-object.ts";
import { parsePrepareReply } from "../prepare-reply.ts";
import { PREPARE_REFUSALS, PrepareRefusedError } from "./refusals.ts";

export function boundValues(bound: BoundWrite, reply: unknown): Record<string, string> | undefined {
  const entries: Array<readonly [string, string]> = [];
  for (const b of bound.binds) {
    let v: unknown;
    try {
      v = b.from(reply);
    } catch {
      return undefined;
    }
    if (typeof v !== "string" || v === "") return undefined;
    entries.push([b.field, v]);
  }
  return Object.fromEntries(entries);
}

export function shownFacts(
  bound: BoundWrite,
  reply: unknown,
): { fields: BeforeStateField[]; notShown: number } | undefined {
  let raw: unknown;
  try {
    raw = bound.prepare.select(reply);
  } catch {
    return undefined;
  }
  // An empty selection would let a bound write reach approval showing nothing (I54): unshowable.
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const all: BeforeStateField[] = [];
  for (const entry of raw as unknown[]) {
    if (!isPlainObject(entry)) return undefined;
    const { label, value } = entry;
    if (typeof label !== "string" || typeof value !== "string") return undefined;
    all.push({ label: sanitisePreviewText(label), value: sanitisePreviewText(value) });
  }
  const fields = all.slice(0, BEFORE_STATE_MAX_FIELDS);
  return { fields, notShown: all.length - fields.length };
}

/**
 * A settler reads the reply as JSON, whatever the dispatcher handed back (`parsePrepareReply`): an
 * error reply refuses as a failed read, anything it cannot show as unshowable. The settler never
 * sees the envelope.
 */
export function replyJson(reply: unknown): unknown {
  const parsed = parsePrepareReply(reply);
  if (parsed.ok) return parsed.value;
  throw new PrepareRefusedError(PREPARE_REFUSALS[parsed.refusal]);
}
