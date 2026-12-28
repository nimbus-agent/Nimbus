/**
 * The rows of the live area. Ink clears the screen when that area is as tall as the terminal, so
 * the running answer gets what the other parts leave, minus one.
 */
import { INPUT_MAX_ROWS, MENU_MAX_ROWS } from "./constants.ts";

/** Margin, title, two choices, bottom border and the hint under it. */
export const APPROVAL_BOX_ROWS = 6;
/** Margin and two borders, around the lines of the input box. */
export const INPUT_CHROME_ROWS = 3;
/** Margin and the line itself. */
export const WORKING_ROWS = 2;

export function inputMaxRows(rows: number): number {
  return Math.max(1, Math.min(INPUT_MAX_ROWS, Math.floor(rows / 6)));
}

/** All six commands fit from the shortest supported terminal on: the box has one line then. */
export function menuMaxRows(rows: number): number {
  return Math.max(1, Math.min(MENU_MAX_ROWS, Math.floor(rows / 3)));
}

export interface LiveParts {
  /** The first text of an answer has a blank line above it; what continues one has none. */
  readonly margin: boolean;
  readonly banner: boolean;
  readonly working: boolean;
  /** Rows of the approval box, or of the input box with its menu and notice. */
  readonly box: number;
}

/** Rows left for the running answer's text. */
export function liveTextRows(rows: number, parts: LiveParts): number {
  const status = 1;
  const others = (parts.banner ? 1 : 0) + (parts.working ? WORKING_ROWS : 0) + parts.box + status;
  return Math.max(0, rows - others - (parts.margin ? 1 : 0) - 1);
}
