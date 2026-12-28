/** Editing the question: the cursor moves by whole characters as a person sees them. */

export interface Editor {
  readonly text: string;
  /** A UTF-16 index between two characters. */
  readonly cursor: number;
}

export type EditorAction =
  | { readonly type: "insert"; readonly text: string }
  | { readonly type: "set"; readonly text: string }
  | {
      readonly type:
        | "left"
        | "right"
        | "home"
        | "end"
        | "backspace"
        | "delete"
        | "kill-line"
        | "kill-word";
    };

export const emptyEditor: Editor = { text: "", cursor: 0 };

const segmenter = new Intl.Segmenter();

function before(text: string, cursor: number): number {
  return cursor <= 0 ? 0 : (segmenter.segment(text).containing(cursor - 1)?.index ?? 0);
}

function after(text: string, cursor: number): number {
  const found = segmenter.segment(text).containing(cursor);
  return found === undefined ? text.length : found.index + found.segment.length;
}

/**
 * An edit can join what stands on both sides of the cursor into one character. The cursor then goes
 * after it.
 */
function settle(text: string, cursor: number): Editor {
  const inside = segmenter.segment(text).containing(cursor);
  const whole = inside === undefined || inside.index === cursor;
  return { text, cursor: whole ? cursor : inside.index + inside.segment.length };
}

/** Home, End and Ctrl+U work on the line the cursor is in. */
function lineStart(text: string, cursor: number): number {
  return cursor === 0 ? 0 : text.lastIndexOf("\n", cursor - 1) + 1;
}

function lineEnd(text: string, cursor: number): number {
  const at = text.indexOf("\n", cursor);
  return at === -1 ? text.length : at;
}

function wordStart(text: string, cursor: number): number {
  const head = text.slice(0, cursor).trimEnd();
  let at = head.length;
  while (at > 0 && head.charAt(at - 1).trim() !== "") {
    at -= 1;
  }
  return at;
}

function cut(editor: Editor, from: number, to: number): Editor {
  return settle(editor.text.slice(0, from) + editor.text.slice(to), from);
}

export function editorReducer(editor: Editor, action: EditorAction): Editor {
  const { text, cursor } = editor;
  switch (action.type) {
    case "insert":
      return settle(
        text.slice(0, cursor) + action.text + text.slice(cursor),
        cursor + action.text.length,
      );
    case "set":
      return { text: action.text, cursor: action.text.length };
    case "left":
      return { text, cursor: before(text, cursor) };
    case "right":
      return { text, cursor: after(text, cursor) };
    case "home":
      return { text, cursor: lineStart(text, cursor) };
    case "end":
      return { text, cursor: lineEnd(text, cursor) };
    case "backspace":
      return cut(editor, before(text, cursor), cursor);
    case "delete":
      return cut(editor, cursor, after(text, cursor));
    case "kill-line":
      return cut(editor, lineStart(text, cursor), cursor);
    case "kill-word":
      return cut(editor, wordStart(text, cursor), cursor);
  }
}
