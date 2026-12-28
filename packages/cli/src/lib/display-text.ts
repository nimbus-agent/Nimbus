import { stripTerminalText } from "./strip-terminal-text.ts";

/** Third-party text of several lines: drops terminal control text but keeps the line breaks. */
export function displayText(s: string): string {
  return s
    .split("\n")
    .map((line) => stripTerminalText(line.replaceAll("\t", "  ")))
    .join("\n");
}
