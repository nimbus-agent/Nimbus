/**
 * Where keys go: the input box, or the approval box while a request is open. It keeps the
 * half-typed text and the history, so neither is lost when one box replaces the other.
 */
import { displayText } from "../lib/display-text.ts";
import { stripTerminalText } from "../lib/strip-terminal-text.ts";
import type { Clock } from "./clock.ts";
import {
  APPROVE_AFTER_KEY_MS,
  APPROVE_AFTER_SHOWN_MS,
  ESC_WAIT_MS,
  PASTE_WAIT_MS,
} from "./constants.ts";
import { ESC, feed, flush, initialParserState, type KeyEvent, type KeyName } from "./key-parser.ts";
import { type Editor, type EditorAction, editorReducer, emptyEditor } from "./line-editor.ts";
import { appendQuery, readHistory } from "./query-history.ts";
import { type HitlRequest, runUnderWay } from "./state.ts";
import type { TuiStore } from "./tui-store.ts";
import { type RunControl, type ScreenShot, screenShot } from "./use-run-control.ts";

/** Why Enter did nothing. */
export type InputNotice = "wait" | "gone" | null;

interface Deps {
  readonly store: TuiStore;
  readonly clock: Clock;
  readonly historyPath: string;
  readonly control: () => RunControl;
  readonly changed: () => void;
}

interface Chunk {
  /** It holds more than one key, so none of them approves. */
  readonly multi: boolean;
  /** What was on screen when it arrived: its keys answer and stop nothing else. */
  readonly shot: ScreenShot;
  /** What was on screen when an Esc cut off from this chunk was pressed. */
  readonly escShot: ScreenShot | undefined;
}

const EDITS: Partial<Record<KeyName, Exclude<EditorAction["type"], "insert" | "set">>> = {
  left: "left",
  right: "right",
  home: "home",
  "ctrl-a": "home",
  end: "end",
  "ctrl-e": "end",
  backspace: "backspace",
  delete: "delete",
  "ctrl-u": "kill-line",
  "ctrl-w": "kill-word",
};

export class Keyboard {
  editor: Editor = emptyEditor;
  notice: InputNotice = null;
  /** The request whose approving key came too soon. */
  tooSoon: string | null = null;

  private parser = initialParserState;
  private history: string[] = [];
  private historyAt: number | null = null;
  private lastKeyAt = Number.NEGATIVE_INFINITY;
  private escShot: ScreenShot | undefined;
  private timer: (() => void) | undefined;

  constructor(private readonly deps: Deps) {}

  async loadHistory(): Promise<void> {
    this.history = await readHistory(this.deps.historyPath);
  }

  /** A paste was given up and its end mark has not come: keys are read as its text. */
  get latePaste(): boolean {
    return this.parser.late;
  }

  dispose(): void {
    this.timer?.();
  }

  data(text: string): void {
    const escWasWaiting = this.parser.pending === ESC && !this.parser.late;
    // Taken before the keys act: one that ends this chunk must not mean what they brought up.
    const shot = screenShot(this.deps.store.getState());
    const { events, state } = feed(this.parser, text);
    this.parser = state;
    const keys = events.length + (state.pending === "" ? 0 : 1);
    this.route(events, {
      multi: keys > 1,
      shot,
      escShot: escWasWaiting ? this.escShot : undefined,
    });
    if (state.pending === ESC) {
      this.escShot = shot;
    }
    this.wait();
  }

  /** A lone Esc, or a paste without its end mark, is acted on when nothing more arrives. */
  private wait(): void {
    this.timer?.();
    const { paste, pending, late } = this.parser;
    if (late || (paste === null && pending === "")) {
      return;
    }
    const ms = paste === null ? ESC_WAIT_MS : PASTE_WAIT_MS;
    this.timer = this.deps.clock.after(ms, () => {
      const { events, state } = flush(this.parser);
      this.parser = state;
      const shot = screenShot(this.deps.store.getState());
      this.route(events, { multi: false, shot, escShot: this.escShot });
    });
  }

  private route(events: KeyEvent[], chunk: Chunk): void {
    events.forEach((event, i) => {
      this.press(event, i === 0 ? chunk : { ...chunk, escShot: undefined });
    });
    this.deps.changed();
  }

  private press(event: KeyEvent, chunk: Chunk): void {
    const control = this.deps.control();
    const now = this.deps.clock.now();
    if (event.type === "key" && event.key === "ctrl-c") {
      this.lastKeyAt = now;
      control.ctrlC();
      return;
    }
    control.otherKey();
    const state = this.deps.store.getState();
    const box = state.hitlQueue[0];
    // Choosing with the arrows in a box that was read is not typing.
    const choosing =
      box !== undefined &&
      event.type === "key" &&
      (event.key === "up" || event.key === "down") &&
      now - state.hitlShownAt >= APPROVE_AFTER_SHOWN_MS;
    if (event.type === "key" && event.key === "escape") {
      control.escape(chunk.escShot ?? chunk.shot);
    } else if (event.type === "paste") {
      this.paste(event.text);
    } else if (box !== undefined) {
      this.boxKey(event, box, chunk);
    } else {
      this.editKey(event);
    }
    if (!choosing) {
      this.lastKeyAt = now;
    }
  }

  private boxKey(
    event: Exclude<KeyEvent, { type: "paste" }>,
    box: HitlRequest,
    chunk: Chunk,
  ): void {
    if (box.requestId !== chunk.shot.front) {
      return;
    }
    const name = event.type === "char" ? event.text : event.key;
    const { store, control } = this.deps;
    if (name === "up" || name === "down") {
      store.dispatch({ type: "hitl-select", choice: name === "up" ? "approve" : "reject" });
      return;
    }
    const chosen = name === "enter" ? store.getState().hitlSelected : undefined;
    if (name === "r" || chosen === "reject") {
      control().answer(box, false);
    } else if (name === "a" || chosen === "approve") {
      this.approve(box, chunk.multi);
    }
  }

  /** A key pressed for something else must not approve. */
  private approve(box: HitlRequest, multi: boolean): void {
    const now = this.deps.clock.now();
    const { hitlShownAt } = this.deps.store.getState();
    const unread =
      now - hitlShownAt < APPROVE_AFTER_SHOWN_MS || now - this.lastKeyAt < APPROVE_AFTER_KEY_MS;
    if (multi || unread) {
      this.tooSoon = box.requestId;
      return;
    }
    this.deps.control().answer(box, true);
  }

  /** A paste is text, wherever the keys go: it never answers and never sends. */
  private paste(text: string): void {
    this.notice = null;
    this.edit({ type: "insert", text: displayText(text.replaceAll(/\r\n?/gu, "\n")) });
  }

  private edit(action: EditorAction): void {
    this.editor = editorReducer(this.editor, action);
  }

  private editKey(event: Exclude<KeyEvent, { type: "paste" }>): void {
    this.notice = null;
    if (event.type === "char") {
      this.edit({ type: "insert", text: stripTerminalText(event.text) });
      return;
    }
    const edit = EDITS[event.key];
    if (edit !== undefined) {
      this.edit({ type: edit });
    } else if (event.key === "up") {
      this.older();
    } else if (event.key === "down") {
      this.newer();
    } else if (event.key === "enter") {
      this.send();
    }
  }

  private older(): void {
    if (this.history.length === 0) {
      return;
    }
    this.historyAt =
      this.historyAt === null ? this.history.length - 1 : Math.max(0, this.historyAt - 1);
    this.recall(this.history[this.historyAt] ?? "");
  }

  private newer(): void {
    if (this.historyAt === null) {
      return;
    }
    const next = this.historyAt + 1;
    this.historyAt = next < this.history.length ? next : null;
    this.recall(this.historyAt === null ? "" : (this.history[next] ?? ""));
  }

  private recall(text: string): void {
    this.edit({ type: "set", text: displayText(text) });
  }

  private send(): void {
    const query = this.editor.text.trim();
    if (query === "") {
      return;
    }
    const state = this.deps.store.getState();
    if (runUnderWay(state)) {
      this.notice = "wait";
    } else if (state.mode === "disconnected") {
      this.notice = "gone";
    } else if (this.deps.control().submit(query)) {
      this.remember(query);
      this.editor = emptyEditor;
      this.historyAt = null;
    }
  }

  private remember(query: string): void {
    void appendQuery(this.deps.historyPath, query)
      .then(() => this.loadHistory())
      // History is best-effort: a filesystem error must not become an unhandled rejection.
      .catch(() => undefined);
  }
}
