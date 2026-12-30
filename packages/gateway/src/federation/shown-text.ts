/** What a colleague sent, as text for the question that the person here answers. */
import { showInvisible } from "../util/invisible-text.ts";
import { oneLine } from "../util/one-line.ts";

const WORDS_MAX = 300;
const INPUTS_ONE_LINE_MAX = 100;
const INPUTS_MAX = 8_000;

/** A colleague's own words: a reason, or the id in an erase request. */
export function shownWords(s: string): string {
  return oneLine(s, WORDS_MAX);
}

/**
 * Everything that goes into a tool, as JSON. Nothing is left out or masked, because the tool gets exactly
 * these values, and a hidden character is shown as its escape. `undefined` when that is more than a
 * person can be expected to read: then nobody is asked.
 */
export function shownInputs(args: unknown): string | undefined {
  if (args === undefined) return "none";
  const json = JSON.stringify(args);
  // Before the layout, which for deeply nested inputs takes a thousand times their space.
  if (json.length > INPUTS_MAX) return undefined;
  const line = showInvisible(json);
  if (line.length <= INPUTS_ONE_LINE_MAX) return line;
  const laidOut = showInvisible(JSON.stringify(args, null, 2));
  return [laidOut, line].find((text) => text.length <= INPUTS_MAX);
}
