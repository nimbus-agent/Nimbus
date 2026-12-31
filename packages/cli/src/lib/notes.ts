import { stripControlChars } from "./strip-control-chars.ts";

/** What the gateway says a number may miss, each note once. The text comes from another process. */
export function noteLines(values: readonly { readonly note?: unknown }[]): string[] {
  const notes = values.flatMap(({ note }) =>
    typeof note === "string" && note !== "" ? [note] : [],
  );
  return [...new Set(notes)].map((note) => `Note: ${stripControlChars(note)}`);
}
