import { type IsKnownUrl, knownUrls, trimEndOf, webHref } from "./known-urls.ts";
import { breakHost, describeUncheckedLink } from "./unchecked-link.ts";

/**
 * Takes the working links and pictures out of an answer, but for the links Nimbus itself supplied.
 *
 * The text of a mail or a ticket was written by somebody else, and the model repeats its links as if
 * Nimbus recommended them. The rule holds inside code too: a terminal makes links there as well, and
 * a backtick that is never closed is no code.
 *
 * Bounds: a bare `evil.example` and a mail address stay, because nothing tells them from `node.js` or
 * from an address that was asked for. A link that is known is not a safe link.
 */

/** No more than this is held back while an answer streams; a longer link is broken, the rest is text. */
const LINK_MAX_CHARS = 2_048;
/** A run of letters longer than this is let go in parts. */
const WORD_MAX_CHARS = 256;
const WORD_PART_CHARS = 200;
/** The longest separator after a scheme, `\:\/\/`. */
const SEPARATOR_CHARS = 6;
/** In an HTML attribute a numeric one needs no `;`. */
const ENTITY = /&(?:#(?:x[0-9a-f]{1,8}|\d{1,8});?|[a-z0-9]{1,9};)/gi;
/** The longest one that can still go on, `&#x` and eight digits. */
const UNFINISHED_ENTITY_CHARS = 11;

/** Schemes that need no `//` (a browser reads `https:/host` as `https://host`). Every `letters://` counts as a link without being listed. */
const BARE_SCHEMES = new Set(
  "blob data facetime file ftp http https javascript mailto ms-settings sms tel vbscript view-source vscode".split(
    " ",
  ),
);

/** After these a browser skips tabs and line breaks: `https:<tab>//host` is `https://host`. */
const SPLIT_SCHEMES = new Set(["ftp", "http", "https", "javascript", "vbscript"]);

/**
 * A tag with attributes: any of them can name an address in ways that only a browser reads. A name
 * too long to wait for counts as one.
 */
const TAG_WITH_ATTRIBUTES = /^<\/?[a-z](?:[a-z0-9-]{0,28}[\s/]|[a-z0-9-]{29})/i;

/** Tags that hide what follows them in a client that renders HTML. */
const HIDING_TAG =
  /^<(?:!|\?|\/?(?:details|iframe|noembed|noframes|noscript|script|style|template|textarea|title|xmp)\b)/i;
const TAG_NAME_MAX_CHARS = 32;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  colon: ":",
  sol: "/",
  period: ".",
  bsol: "\\",
  commat: "@",
  lpar: "(",
  lsqb: "[",
  excl: "!",
  NewLine: "\n",
  Tab: "\t",
};

/**
 * Terminal control characters, direction marks and invisible characters, which can make a link, turn
 * text round, or split a word that would otherwise be recognised.
 */
const DROPPED =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes.
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;

const PLAIN = /^[^!\]<\\/A-Za-z0-9\n]+/;
const WORD = /^[A-Za-z0-9][A-Za-z0-9+.-]*/;

/** What one step took from the text and what it gives out; undefined: more text is needed. */
type Step = { readonly take: number; readonly out: string } | undefined;

/** A link's length: up to white space, a quote, a bracket, or a `)` that it did not open. */
function linkLength(text: string): { length: number; ended: boolean } {
  let depth = 0;
  for (let i = 0; i < Math.min(text.length, LINK_MAX_CHARS); i++) {
    const c = text.charAt(i);
    if (c === "(") depth += 1;
    if (c === ")") depth -= 1;
    if (depth < 0 || /[\s<>"`|^{}[\]]/.test(c)) return { length: i, ended: true };
  }
  return {
    length: Math.min(text.length, LINK_MAX_CHARS),
    ended: text.length >= LINK_MAX_CHARS,
  };
}

/**
 * A browser reads `https&#58;//` as a link, so an encoded character is looked at as what it is. An
 * encoded `&` stays: decoded, it could make a new entity out of what a client shows as plain text.
 */
function decodeEntity(entity: string): string {
  const numeric = /^&#(?:x([0-9a-f]+)|(\d+));?$/i.exec(entity);
  if (numeric === null) return NAMED_ENTITIES[entity.slice(1, -1)] ?? entity;
  const code = numeric[1] === undefined ? Number(numeric[2]) : Number.parseInt(numeric[1], 16);
  return code < 0x80 && code !== 0x26 ? String.fromCodePoint(code) : entity;
}

/** Whether a scheme and what follows it start a link; `seen` is `after` as a browser reads it. */
function startsLink(scheme: string, after: string, seen: string): boolean {
  if (/^\\?:(?:\\?\/){2}/.test(after)) return true;
  return BARE_SCHEMES.has(scheme) && /^\\?:\S/.test(seen);
}

/** The start of an encoded character at the end of the text, when more of it may come. */
function unfinishedEntity(text: string): string {
  const at = text.lastIndexOf("&");
  if (at === -1 || text.length - at > UNFINISHED_ENTITY_CHARS) return "";
  const tail = text.slice(at);
  return /^&(?:#x?[0-9a-f]*|[a-z0-9]*)$/i.test(tail) ? tail : "";
}

/** Endings by which a word in a label reads as a site; `run-ask.ts` or `README.md` does not. */
const SITE_ENDINGS = new Set(
  "ai app biz cloud co com de dev edu eu gov il info io me net org uk us".split(" "),
);
const LABEL_MAX_CHARS = 300;

/** The site that a reader sees in a word: `bank.com` in `bank.com-login` and in `bank.com.x` too. */
function siteIn(word: string): string[] {
  const parts = word.split(".");
  for (let i = parts.length - 1; i > 0; i -= 1) {
    const ending = parts[i]?.split("-", 1)[0] ?? "";
    if (parts[i - 1] !== "" && SITE_ENDINGS.has(ending)) {
      return [[...parts.slice(0, i), ending].join(".")];
    }
  }
  return [];
}

/** `[bank.example.com](https://docs.example/x)`: the label names a site that the link does not go to. */
function namesAnotherSite(label: string, host: string): boolean {
  const sites = label
    .toLowerCase()
    .split(/[^a-z0-9.-]/)
    .flatMap(siteIn);
  return sites.some((site) => host !== site && !host.endsWith(`.${site}`));
}

/** Markdown reads `https\://` as `https://`. */
function withoutEscapes(raw: string): string {
  return raw.replaceAll(/\\([!-/:-@[-`{-~])/g, "$1");
}

export class AnswerTextFilter {
  /** The start of an encoded character whose end has not come. */
  private entity = "";
  private held = "";
  /** The last two characters that are no space, and the last two of all: where a link may stand. */
  private lastInk = "";
  private lastTwo = "";
  private line = "";
  private inFence = false;

  /** The end of what was read, for the label of a link. */
  private recent = "";

  constructor(private readonly isKnown: IsKnownUrl) {}

  /** The part of the answer that can be shown now. However the text is cut, the whole is the same. */
  push(chunk: string): string {
    this.take(this.entity + chunk, false);
    return this.run(false);
  }

  /** The rest, when no more text comes. The filter can be used for another answer afterwards. */
  end(): string {
    this.take(this.entity, true);
    const rest = this.run(true);
    this.lastInk = "";
    this.lastTwo = "";
    this.recent = "";
    this.line = "";
    this.inFence = false;
    return rest;
  }

  private take(text: string, final: boolean): void {
    this.entity = final ? "" : unfinishedEntity(text);
    this.held += text
      .slice(0, text.length - this.entity.length)
      .replaceAll(ENTITY, decodeEntity)
      .replaceAll(DROPPED, "");
  }

  private run(final: boolean): string {
    let out = "";
    while (this.held !== "") {
      const step = this.step(this.held, final);
      if (step === undefined) break;
      // What is left out does not change where the text after it stands.
      if (step.out !== "") this.note(this.held.slice(0, step.take));
      this.held = this.held.slice(step.take);
      out += step.out;
    }
    return out;
  }

  private note(taken: string): void {
    const ink = taken.trimEnd();
    this.lastInk = (this.lastInk + ink.replaceAll(/\s/g, "")).slice(-2);
    this.lastTwo = (this.lastTwo + taken).slice(-2);
    this.recent = (this.recent + taken).slice(-LABEL_MAX_CHARS);
    if (taken === "\n") {
      if (/^ {0,3}(?:`{3}|~{3})/.test(this.line)) this.inFence = !this.inFence;
      this.line = "";
    } else if (this.line.length < 8) {
      this.line += taken;
    }
  }

  private step(text: string, final: boolean): Step {
    const plain = PLAIN.exec(text)?.[0];
    if (plain !== undefined) return { take: plain.length, out: plain };
    switch (text.charAt(0)) {
      case "\n":
        return { take: 1, out: "\n" };
      case "!":
        // A picture loads by itself; without the `!` it is a link, which the rule for links covers.
        // A `!` that stands before this one must not take its place.
        return this.pair(text, final, "[", this.lastTwo.endsWith("!") ? " " : "");
      case "]":
        // `[name]: target` is a definition, which a client does not show at all.
        return this.pair(text, final, ":", "] ");
      case "<":
        return this.tag(text, final);
      case "/":
      case "\\":
        return this.slashes(text, final);
      default:
        return this.word(text, final);
    }
  }

  /** The first character, written as `out` when `next` follows it. */
  private pair(text: string, final: boolean, next: string, out: string): Step {
    if (text.length < 2 && !final) return undefined;
    return { take: 1, out: text.charAt(1) === next ? out : text.charAt(0) };
  }

  private tag(text: string, final: boolean): Step {
    if (this.inFence) return { take: 1, out: "<" };
    // Markdown lets a target in `<...>` hold tabs, which a browser then skips.
    if (this.lastInk === "](") return { take: 1, out: "&lt;" };
    const undecided = text.length < TAG_NAME_MAX_CHARS && /^<\/?[a-z0-9-]*$/i.test(text);
    if (undecided && !final) return undefined;
    const isTag = HIDING_TAG.test(text) || TAG_WITH_ATTRIBUTES.test(text);
    return { take: 1, out: isTag ? "&lt;" : "<" };
  }

  /** `//host`, or any longer row of slashes, is a link only where a link's target stands; elsewhere it is a comment or a path. */
  private slashes(text: string, final: boolean): Step {
    const first = text.charAt(0);
    if (!/[("'=<]$/.test(this.lastInk)) return { take: 1, out: first };
    const seen = text.replaceAll(/[\t\n]/g, "");
    // An endless row is shortened, never let go: its end is still where a link's target stands.
    const row = /^[/\\\t\n]+/.exec(text)?.[0].length ?? 1;
    if (row >= LINK_MAX_CHARS) return { take: 1, out: "" };
    if (row === text.length && !final) return undefined;
    const isTarget = /^[/\\]{2,}[^\s/\\]/.test(seen);
    return isTarget ? this.link(text, final) : { take: 1, out: first };
  }

  private word(text: string, final: boolean): Step {
    const word = WORD.exec(text)?.[0] ?? text.charAt(0);
    if (word.length > WORD_MAX_CHARS) {
      const part = word.slice(0, WORD_PART_CHARS);
      return { take: part.length, out: part.replaceAll(/www\./gi, "www[.]") };
    }
    const after = text.slice(word.length);
    if (after === "" && !final) return undefined;
    if (/^www\../i.test(word)) return this.link(text, final);
    if (this.startsStatusLine(word)) {
      if (/^\s{0,19}\\?$/.test(after) && !final) return undefined;
      const forged = /^(?:\s{20}|\s*\\?[:*_])/.test(after);
      if (forged) return { take: word.length, out: `${word} (the model's words)` };
    }
    if (!/^\\?:/.test(after) && after !== "\\") return { take: word.length, out: word };
    const scheme = word.toLowerCase();
    const seen = SPLIT_SCHEMES.has(scheme) ? after.replaceAll(/[\t\n]/g, "") : after;
    const decided = final || seen.length >= SEPARATOR_CHARS || /\s/.test(seen);
    if (!decided) return undefined;
    return startsLink(scheme, after, seen)
      ? this.link(text, final)
      : { take: word.length, out: word };
  }

  private knownLink(raw: string, text: string): Step {
    const url = withoutEscapes(raw);
    const href = webHref(url);
    if (href === undefined || !this.isKnown(href)) return undefined;
    const { hostname } = new URL(href);
    if (this.lastInk !== "](" || !namesAnotherSite(this.label(), hostname)) {
      return { take: raw.length, out: url };
    }
    if (text.charAt(raw.length) !== ")") return undefined;
    return { take: raw.length + 1, out: `${url}) (goes to ${breakHost(hostname)})` };
  }

  private label(): string {
    return this.recent.slice(this.recent.lastIndexOf("[") + 1);
  }

  /** `Status in the index`, the start of the line that Nimbus itself adds (`status-line.ts`). */
  private startsStatusLine(word: string): boolean {
    if (!/^index$/i.test(word)) return false;
    const words = ` ${this.recent.toLowerCase()}`.replaceAll(/[\W_]+/g, " ");
    return words.endsWith(" status in the ");
  }

  private link(text: string, final: boolean): Step {
    const { length, ended } = linkLength(text);
    if (!ended && !final) return undefined;
    const whole = text.slice(0, length);
    const raw = trimEndOf(whole, ".,;:!?'*_~");
    if (raw === "") return { take: 1, out: text.charAt(0) };
    const known = this.knownLink(whole, text) ?? this.knownLink(raw, text);
    if (known !== undefined) return known;
    const url = withoutEscapes(raw);
    const note = describeUncheckedLink(url);
    // Cut at the limit: what follows must not join the end of the note to a new address.
    const rest = length === LINK_MAX_CHARS ? " ... " : "";
    const shown = this.lastTwo === "](" ? note : `(${note})`;
    return { take: raw.length, out: shown + rest };
  }
}

/** The filter over a text that is there as a whole. */
export function filterAnswerText(text: string, urls: Iterable<string>): string {
  const known = knownUrls(urls);
  const filter = new AnswerTextFilter((href) => known.has(href));
  return filter.push(text) + filter.end();
}
