/**
 * Who a ticket is assigned to stays on this computer (owner's decision of 2026-12-29). The tickets' metadata holds
 * the assignees' account ids; this takes them out of whatever leaves: replies to connections that are not the
 * owner's, the HTTP API, paired computers, and what a model's index tools return.
 */
const KEY = "assignee_ids";

/** The key and its list in text that is not whole JSON, such as a row that was cut short. */
const IN_TEXT = /"assignee_ids\\*"\s*:\s*\[[^\]]*\]?,?/g;

function fromText(text: string): string {
  if (!text.includes(KEY)) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text.replace(IN_TEXT, "");
  }
  return typeof parsed === "object" && parsed !== null ? JSON.stringify(strip(parsed)) : text;
}

/** `value` is what `JSON.parse` returns: no cycles, no class instances. */
function strip(value: unknown): unknown {
  if (typeof value === "string") return fromText(value);
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map(strip);
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== KEY)
      .map(([key, v]) => [key, strip(v)]),
  );
}

/** `value` without any `assignee_ids`, also inside metadata sent as JSON text; the same value when it has none. */
export function withoutAssigneeIds<T>(value: T): T {
  const wire = JSON.stringify(value) as string | undefined;
  return wire?.includes(KEY) === true ? (strip(JSON.parse(wire)) as T) : value;
}

/** The same for a reply body, which may be JSON or plain text. */
export const bodyWithoutAssigneeIds = fromText;
