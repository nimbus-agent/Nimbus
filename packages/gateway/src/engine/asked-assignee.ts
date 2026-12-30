import { type AskedState, askedState, excludesState, withoutStateWords } from "./asked-state.ts";
import { namedListTypes } from "./index-count-question.ts";
import { namedSources } from "./question-sources.ts";

/** Whose tickets a question asks for. `several`: more than one person, which one list cannot answer. */
export type AskedAssignee =
  { readonly who: "me" | "nobody" | "several" } | { readonly who: "person"; readonly name: string };

export type AskedAssigneeList = {
  readonly assignee: AskedAssignee;
  readonly services: readonly string[];
  readonly labels: readonly string[];
  /** Undefined when the question names more than one state ("open or closed"). */
  readonly state: AskedState | undefined;
};

const ASSIGNED_TO = /\bassigned to\b/gi;
const UNASSIGNED = /\bunassigned\b/gi;
const NEGATED =
  /(?:\b(?:not|never|no longer|without|except|excluding|besides)|n't)(?:\s+\w+){0,2}\s*$/i;
const wordSet = (words: string): ReadonlySet<string> => new Set(words.split(" "));
const wordsIn = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u);

/** A time or an event the list knows nothing of: "assigned to Dana last week", "assigned to me and overdue". */
const MORE_THAN_A_LIST = wordSet(
  "last past since before after between until during yesterday today tomorrow overdue due opened created merged resolved started finished completed done changed updated newest oldest latest week month year priority sprint",
);

/** Words that end a name. */
const NAME_ENDS = wordSet(
  "in on with by for from at to of that which who are is have has open closed right now currently still please and or but not",
);
const NOBODY: ReadonlySet<string> = new Set(["nobody", "no one", "no-one", "noone", "none"]);
const ANYBODY = /^(?:anyone|anybody)\b/i;
/** "The backend team", "someone else", "her": how a phrase starts that is no person's name. */
const NO_NAME_START = wordSet(
  "the a an my our your this that these those some someone somebody any anyone anybody every everyone everybody all each which what who whom whoever you him her them us it",
);
const TEAMS = wordSet("team teams");

function isNoName(phrase: string): boolean {
  const words = wordsIn(phrase);
  return NO_NAME_START.has(words[0] ?? "") || words.some((word) => TEAMS.has(word));
}

const NAME_WORDS = 3;

/** The words after "assigned to", up to what ends a name. */
function nameAfter(text: string): { readonly name: string; readonly next: string } {
  const [phrase = ""] = text.split(/[?!.,;:()\n\0]/, 1);
  const words = phrase.trim().split(/\s+/);
  const end = words.findIndex((w) => NAME_ENDS.has(w.toLowerCase()));
  const kept = end === -1 ? words : words.slice(0, end);
  return {
    name: kept.slice(0, NAME_WORDS).join(" "),
    next: end === -1 ? "" : (words[end] ?? "").toLowerCase(),
  };
}

function assigneeIn(text: string): AskedAssignee | undefined {
  const named = [...text.matchAll(ASSIGNED_TO)];
  const without = [...text.matchAll(UNASSIGNED)];
  const [first] = [...named, ...without];
  if (first === undefined) return undefined;
  if (named.length + without.length > 1) return { who: "several" };
  const negated = NEGATED.test(text.slice(0, first.index));
  if (without.length > 0) return negated ? undefined : { who: "nobody" };
  const after = text.slice(first.index + first[0].length);
  if (ANYBODY.test(after.trim())) return negated ? { who: "nobody" } : undefined;
  if (negated) return undefined;
  const { name, next } = nameAfter(after);
  if (next === "and" || next === "or") return { who: "several" };
  if (NOBODY.has(name.toLowerCase())) return { who: "nobody" };
  if (/^(?:me|myself)$/i.test(name)) return { who: "me" };
  return name === "" || isNoName(name) ? undefined : { who: "person", name };
}

/**
 * "Which open Jira tickets are assigned to Dana?", "What is unassigned in Linear?": the list a question asks for.
 * Undefined when it asks for none, names no source, or asks for more than such a list can say.
 */
export function askedAssigneeList(question: string): AskedAssigneeList | undefined {
  const { services, labels, text } = namedSources(question);
  if (services.length === 0 || excludesState(question)) return undefined;
  if (
    wordsIn(text).some((word) => MORE_THAN_A_LIST.has(word)) ||
    !namedListTypes(question).includes("issue")
  )
    return undefined;
  const assignee = assigneeIn(text);
  if (assignee === undefined) return undefined;
  const state = askedState(question);
  const namesStates = withoutStateWords(question) !== question;
  return { assignee, services, labels, state: state ?? (namesStates ? undefined : "open") };
}
