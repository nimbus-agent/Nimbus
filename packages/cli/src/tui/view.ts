/** What the live area shows for a state: its texts, and the rows each part takes. */
import { displayText } from "../lib/display-text.ts";
import { withoutLastNewlines } from "./blocks.ts";
import { type MenuRow, menuItems, menuRows } from "./commands-menu.ts";

import type { Keyboard } from "./keyboard.ts";
import {
  APPROVAL_BOX_ROWS,
  INPUT_CHROME_ROWS,
  inputMaxRows,
  liveTextRows,
  menuMaxRows,
} from "./layout.ts";
import { INPUT_PADDING_COLS } from "./QueryInput.tsx";
import { type CursorRow, cursorRows, tailRows } from "./screen-rows.ts";
import { runUnderWay, type TuiState } from "./state.ts";
import type { StopHint } from "./use-run-control.ts";

export function statusLeft(state: TuiState, hint: StopHint): string {
  if (state.mode === "disconnected") {
    return "Ctrl+C to exit";
  }
  if (hint === "again") {
    return "Press Ctrl+C again to exit";
  }
  return hint === "stopped" ? "Stopped. Press Ctrl+C twice to exit" : "/ for commands";
}

function inputNotice(state: TuiState, keys: Keyboard): string | null {
  if (keys.latePaste) {
    return "The paste has not ended, so keys are text; Ctrl+C ends it";
  }
  if (keys.notice === "wait" && runUnderWay(state)) {
    return "Wait for the answer, or press Ctrl+C to stop it";
  }
  if (keys.notice === "unknown") {
    return `Unknown command ${keys.editor.text.trim()}. Type / to see them.`;
  }
  if (keys.notice === "gone" && state.mode === "disconnected") {
    return "Not sent: the gateway is disconnected";
  }
  return null;
}

interface InputView {
  readonly lines: readonly CursorRow[];
  readonly menu: readonly MenuRow[];
  readonly notice: string | null;
  /** Rows of whichever box is shown. */
  readonly boxRows: number;
}

/** The input box; no lines while the approval box stands in its place. */
function inputView(state: TuiState, keys: Keyboard, cols: number, height: number): InputView {
  if (state.hitlQueue.length > 0) {
    return { lines: [], menu: [], notice: null, boxRows: APPROVAL_BOX_ROWS };
  }
  const { text, cursor } = keys.editor;
  const lines = cursorRows(text, cursor, cols - INPUT_PADDING_COLS, inputMaxRows(height));
  const notice = inputNotice(state, keys);
  const menu = menuRows(menuItems(text), keys.selected, menuMaxRows(height));
  const boxRows = INPUT_CHROME_ROWS + lines.length + menu.length + (notice === null ? 0 : 1);
  return { lines, menu, notice, boxRows };
}

export interface LiveView extends InputView {
  readonly working: boolean;
  /** The last rows of the running answer. */
  readonly live: readonly string[];
}

export function liveView(state: TuiState, keys: Keyboard, cols: number, height: number): LiveView {
  const input = inputView(state, keys, cols, height);
  const working = state.hitlQueue.length === 0 && runUnderWay(state);
  if (state.liveBuffer === "") {
    return { ...input, working, live: [] };
  }
  const room = liveTextRows(height, {
    margin: !state.answerStarted,
    banner: state.mode === "disconnected",
    working,
    box: input.boxRows,
  });
  const text = withoutLastNewlines(displayText(state.liveBuffer));
  return { ...input, working, live: tailRows(text, cols - 2, room) };
}
