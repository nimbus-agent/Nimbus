import { AtTimeError } from "../util/point-in-time-parse.ts";
import { type AskedState, askedState, withoutStateWords } from "./asked-state.ts";
import { type Clock, EVENTS, type EventWord, NEWEST, spansIn } from "./asked-time.ts";
import { questionSearchTerms } from "./question-search-terms.ts";
import { maskQuoted } from "./quoted-text.ts";

/**
 * "Which pull requests were merged in the last week?", "the newest incident": a kind of item, what happened to it, and
 * a span of time or the newest. Answered from the stored time of that event, not from words.
 *
 * Only for a question that asks nothing else. With a topic in it ("merged last week about payments") the word search
 * is needed, so nothing is recognised here: a miss costs the list, a wrong hit would hide what was asked about.
 */
export type AskedEvent = {
  readonly word: EventWord;
  /** The index types asked for. */
  readonly types: readonly string[];
  /** The words of the question for them: "pull requests". */
  readonly noun: string;
  /** Epoch ms; without it, the newest ones are asked for. */
  readonly fromMs?: number;
  readonly toMs?: number;
  /** Also asked for: "open tickets created last week". */
  readonly state?: AskedState;
};

type Kind = { readonly re: RegExp; readonly types: readonly string[]; readonly noun: string };

const KINDS: readonly Kind[] = [
  // "MR" in capitals only: "Mr" is a person.
  {
    re: /\b(?:[Pp][Rr]s?|MRs?|(?:[Pp]ull|[Mm]erge) [Rr]equests?)\b/g,
    types: ["pr"],
    noun: "pull requests",
  },
  { re: /\b(?:issues?|tickets?)\b/gi, types: ["issue"], noun: "issues" },
  { re: /\bdeployments?\b/gi, types: ["deployment"], noun: "deployments" },
  { re: /\bincidents?\b/gi, types: ["incident", "response_incident"], noun: "incidents" },
];

/** Words that `FILLER` drops and that can be what was changed. */
const FIELD = /\b(?:titles?|names?|project|repo|repository|date|time)\b/i;

/** Which events each kind can have; the first is meant when the question names none, where one is given. */
const EVENTS_OF: Readonly<Record<string, readonly EventWord[]>> = {
  pr: ["opened", "merged", "updated"],
  issue: ["opened", "resolved", "updated"],
  deployment: ["started"],
  incident: ["opened", "started", "resolved"],
};
/** "Incidents yesterday" are those that began then; "pull requests yesterday" may mean several things. */
const HAPPENS: ReadonlySet<string> = new Set(["deployment", "incident"]);

const NEGATION = /\b(?:not|never|without|except|excluding|besides)\b|n't\b/i;
function blank(text: string, known: string): string {
  const at = text.toLowerCase().indexOf(known.toLowerCase());
  if (at === -1 || known === "") return text;
  return text.slice(0, at) + " ".repeat(known.length) + text.slice(at + known.length);
}

/** Words that ask for a list or a number and name nothing to look for. */
const FILLER =
  /\b(?:many|number|count|total|there|during|within|over|since|new|recent|recently|ones?|repository|repo|project|happened|happen|today|now|get|find|see|every|each|date|time|name|title|titles|names)\b/gi;

function without(text: string, matches: readonly RegExpMatchArray[]): string {
  let out = text;
  for (const m of matches) {
    const start = m.index ?? 0;
    out = out.slice(0, start) + " ".repeat(m[0].length) + out.slice(start + m[0].length);
  }
  return out;
}

type Named = { readonly kind: Kind; readonly words: readonly RegExpMatchArray[] };

/** The one kind of item the question names. */
function namedKind(text: string): Named | undefined {
  const found = KINDS.map((kind) => ({ kind, words: [...text.matchAll(kind.re)] })).filter(
    (k) => k.words.length > 0,
  );
  return found.length === 1 ? found[0] : undefined;
}

/** The one span the question names; `null` when it names two, or a date that is none or not yet. */
function namedSpan(
  text: string,
  clock: Clock,
): ReturnType<typeof spansIn>[number] | null | undefined {
  try {
    const spans = spansIn(text, clock);
    return spans.length > 1 ? null : spans[0];
  } catch (e) {
    if (e instanceof AtTimeError) return null;
    throw e;
  }
}

function eventMeant(
  type: string,
  named: readonly EventWord[],
  hasSpan: boolean,
): EventWord | undefined {
  const can = EVENTS_OF[type] ?? [];
  const [word] = named;
  if (word === undefined) return HAPPENS.has(type) || !hasSpan ? can[0] : undefined;
  return new Set(named).size === 1 && can.includes(word) ? word : undefined;
}

/** `ignore`: what the caller already understood of the question (a repository's name). */
export function askedEvent(
  question: string,
  clock: Clock,
  ignore: readonly string[] = [],
): AskedEvent | undefined {
  // Quoted text is something to look for.
  if (maskQuoted(question) !== question || NEGATION.test(question)) return undefined;
  const text = ignore.reduce((t, known) => blank(t, known), question);
  const named = namedKind(text);
  const span = namedSpan(text, clock);
  if (named === undefined || span === null) return undefined;
  const events = EVENTS.flatMap(([re, word]) => [...text.matchAll(re)].map((m) => ({ m, word })));
  const { types, noun } = named.kind;
  const type = types[0] ?? "";
  const words = events.map((e) => e.word);
  const word = eventMeant(type, words, span !== undefined);
  if (word === undefined) return undefined;
  if (word === "updated" && FIELD.test(text)) return undefined;
  const understood = [...named.words, ...events.map((e) => e.m), ...(span ? [span.words] : [])];
  const rest = without(text, understood);
  const newest = [...rest.matchAll(NEWEST)];
  if (span === undefined && newest.length === 0) return undefined;
  const state = type === "pr" || type === "issue" ? askedState(rest) : undefined;
  const bare = without(rest, newest);
  const plain = state === undefined ? bare : withoutStateWords(bare);
  if (questionSearchTerms(plain.replaceAll(FILLER, " ")) !== undefined) return undefined;
  return { word, types, noun, ...span?.span, ...(state === undefined ? {} : { state }) };
}
