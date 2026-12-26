// The text of one tool as a user MCP server lists it, and how it is cut for the owner's prompt.
// A listed entry is a third party's: nothing here trusts its shape.

export function listedField(entry: unknown, name: "description" | "inputSchema"): unknown {
  if (typeof entry !== "object" || entry === null) return undefined;
  return (entry as Record<string, unknown>)[name];
}

export function listedDescription(entry: unknown): string {
  const d = listedField(entry, "description");
  return typeof d === "string" ? d : "";
}

/** The first `max` code points of `s`, so a cut never splits a surrogate pair. */
export function cutDescription(s: string, max: number): string {
  return s.length <= max ? s : Array.from(s).slice(0, max).join("");
}

/** {@link cutDescription} for text whose cut the owner must know about. */
export function cutAndSay(s: string, max: number): string {
  const cut = cutDescription(s, max);
  const more = s.length - cut.length;
  return more === 0 ? s : `${cut} [cut here; ${String(more)} more characters]`;
}
