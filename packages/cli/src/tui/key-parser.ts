/** What a terminal in raw mode sends, read as keys and pastes; keeps its state between chunks. */

export type KeyName =
  | "enter"
  | "tab"
  | "escape"
  | "ctrl-c"
  | "ctrl-a"
  | "ctrl-e"
  | "ctrl-u"
  | "ctrl-w"
  | "backspace"
  | "delete"
  | "left"
  | "right"
  | "up"
  | "down"
  | "home"
  | "end"
  | "other";

export type KeyEvent =
  | { readonly type: "key"; readonly key: KeyName }
  | { readonly type: "char"; readonly text: string }
  | { readonly type: "paste"; readonly text: string };

export interface ParserState {
  /** The start of a key sequence that was cut off. */
  readonly pending: string;
  /** The text of a paste whose end mark has not come; `null` when no paste is open. */
  readonly paste: string | null;
}

export const initialParserState: ParserState = { pending: "", paste: null };

export const ESC = "\x1b";
const PASTE_END = `${ESC}[201~`;

const CONTROL_KEYS: Readonly<Record<string, KeyName>> = {
  "\r": "enter",
  "\n": "enter",
  "\x01": "ctrl-a",
  "\x03": "ctrl-c",
  "\x05": "ctrl-e",
  "\x08": "backspace",
  "\t": "tab",
  "\x15": "ctrl-u",
  "\x17": "ctrl-w",
  "\x7f": "backspace",
};

const LETTER_KEYS: Readonly<Record<string, KeyName>> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  F: "end",
  H: "home",
};

const TILDE_KEYS: Readonly<Record<string, KeyName>> = {
  "1": "home",
  "3": "delete",
  "4": "end",
  "7": "home",
  "8": "end",
};

interface Read {
  readonly length: number;
  /** `paste-start` opens a paste. */
  readonly event: KeyEvent | "paste-start";
}

const key = (name: KeyName): KeyEvent => ({ type: "key", key: name });

function csiEvent(sequence: string): KeyEvent | "paste-start" {
  const final = sequence.at(-1) ?? "";
  const params = sequence.slice(2, -1);
  if (final !== "~") {
    return key(LETTER_KEYS[final] ?? "other");
  }
  if (params === "200") {
    return "paste-start";
  }
  return key(TILDE_KEYS[params.split(";")[0] ?? ""] ?? "other");
}

/** `ESC [ …`; `null` while its last byte has not come. */
function readCsi(input: string, at: number): Read | null {
  for (let i = at + 2; i < input.length; i++) {
    const code = input.codePointAt(i) ?? 0;
    // A control key inside a broken sequence is still a key: Ctrl+C is never swallowed.
    if (code < 0x20) {
      return { length: i - at, event: key("other") };
    }
    if (code >= 0x40 && code <= 0x7e) {
      return { length: i - at + 1, event: csiEvent(input.slice(at, i + 1)) };
    }
  }
  return null;
}

/** `ESC O x`, the other form of the arrows. */
function readSs3(input: string, at: number): Read | null {
  const final = input[at + 2];
  if (final === undefined) {
    return null;
  }
  if (final < " ") {
    return { length: 2, event: key("other") };
  }
  return { length: 3, event: key(LETTER_KEYS[final] ?? "other") };
}

function readEscape(input: string, at: number): Read | null {
  const next = input.codePointAt(at + 1);
  if (next === undefined) {
    return null;
  }
  if (next === 0x5b) {
    return readCsi(input, at);
  }
  if (next === 0x4f) {
    return readSs3(input, at);
  }
  // Esc, then a control key or another Esc: a lone Esc.
  if (next < 0x20 || next === 0x7f) {
    return { length: 1, event: key("escape") };
  }
  return { length: 1 + String.fromCodePoint(next).length, event: key("other") };
}

function readPlain(input: string, at: number): Read {
  const code = input.codePointAt(at) ?? 0;
  const ch = String.fromCodePoint(code);
  const name = CONTROL_KEYS[ch];
  if (name !== undefined) {
    return { length: 1, event: key(name) };
  }
  if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
    return { length: 1, event: key("other") };
  }
  return { length: ch.length, event: { type: "char", text: ch } };
}

export interface Parsed {
  readonly events: KeyEvent[];
  readonly state: ParserState;
}

export function feed(state: ParserState, chunk: string): Parsed {
  const events: KeyEvent[] = [];
  let input = state.pending + chunk;
  let paste = state.paste;
  let at = 0;
  while (at < input.length) {
    if (paste !== null) {
      // Searched with what came before, so an end mark cut in two is still found.
      const all = paste + input.slice(at);
      const end = all.indexOf(PASTE_END);
      if (end === -1) {
        return { events, state: { pending: "", paste: all } };
      }
      events.push({ type: "paste", text: all.slice(0, end) });
      paste = null;
      input = all.slice(end + PASTE_END.length);
      at = 0;
      continue;
    }
    const read = input[at] === ESC ? readEscape(input, at) : readPlain(input, at);
    if (read === null) {
      return { events, state: { pending: input.slice(at), paste: null } };
    }
    at += read.length;
    if (read.event === "paste-start") {
      paste = "";
    } else {
      events.push(read.event);
    }
  }
  return { events, state: { pending: "", paste } };
}

/** No more bytes are coming: a lone Esc is the key, and a paste without an end mark is over. */
export function flush(state: ParserState): Parsed {
  const events: KeyEvent[] = [];
  if (state.paste !== null) {
    let text = state.paste;
    for (let n = PASTE_END.length - 1; n > 0; n--) {
      if (text.endsWith(PASTE_END.slice(0, n))) {
        text = text.slice(0, -n);
        break;
      }
    }
    events.push({ type: "paste", text });
  } else if (state.pending === ESC) {
    events.push(key("escape"));
  }
  return { events, state: initialParserState };
}
