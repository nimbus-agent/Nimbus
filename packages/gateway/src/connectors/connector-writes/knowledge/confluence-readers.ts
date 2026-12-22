// The before-state readers of the Confluence page writes.

import {
  beforeReplyJson,
  codePointLength,
  excerptHead,
  excerptTail,
  presentFields,
  requiredStringAt,
  stringAt,
} from "../before-select.ts";
import type { BeforeStateField } from "../types.ts";

/**
 * Confluence `confluence_page_get` (before-state), for a comment: title, space, version; never
 * `body.storage` (the B3 update and append selectors below show a capped excerpt of it).
 */
export function selectConfluencePageIdentity(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  return [
    { label: "Title", value: requiredStringAt(j, ["title"]) },
    ...presentFields([
      ["Space", stringAt(j, ["space", "key"])],
      ["Version", stringAt(j, ["version", "number"])],
    ]),
  ];
}

/** Title, space and version of a Confluence page (each capped), the title required. */
function confluenceIdentity(j: unknown): BeforeStateField[] {
  return [
    { label: "Title", value: excerptHead(requiredStringAt(j, ["title"])) },
    ...presentFields([
      ["Space", stringAt(j, ["space", "key"])],
      ["Version", stringAt(j, ["version", "number"])],
    ]).map((f) => ({ label: f.label, value: excerptHead(f.value) })),
  ];
}

/** The page's `body.storage.value`, "" when absent. */
function confluenceBody(j: unknown): string {
  return stringAt(j, ["body", "storage", "value"]) ?? "";
}

/**
 * Confluence `confluence_page_get`, for an update (which replaces the title and the WHOLE body):
 * title, space, version; whether the write's `versionNumber` matches the current version (the
 * schema takes an integer; this compares `String(...)`); the current length; and the start of the
 * current body (`excerptHead`), or `(empty)`.
 */
export function selectConfluenceReplaceHead(
  reply: unknown,
  picked: Readonly<Record<string, unknown>>,
): readonly BeforeStateField[] {
  const expected = String(picked["versionNumber"]);
  const j = beforeReplyJson(reply);
  const out = confluenceIdentity(j);
  const current = stringAt(j, ["version", "number"]);
  if (current !== undefined) {
    out.push({
      label: "Version check",
      value:
        expected === current
          ? `matches; the write saves version ${String(Number(current) + 1)}`
          : excerptHead(
              `does not match the current version ${current}: Confluence will refuse the write`,
            ),
    });
  }
  const body = confluenceBody(j);
  out.push(
    {
      label: "Current length",
      value: `${String(codePointLength(body))} characters (all replaced)`,
    },
    { label: "Current body (start)", value: body === "" ? "(empty)" : excerptHead(body) },
  );
  return out;
}

/**
 * Confluence `confluence_page_get`, for an append (one read, the owner brief; the connector's own
 * GET and PUT run after approval): title, space, version, the current length, and the END of the
 * current body (`excerptTail`, where the append lands), or `(empty)`.
 */
export function selectConfluenceAppendTail(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const body = confluenceBody(j);
  return [
    ...confluenceIdentity(j),
    { label: "Current length", value: `${String(codePointLength(body))} characters (kept)` },
    { label: "Current body (end)", value: body === "" ? "(empty)" : excerptTail(body) },
  ];
}
