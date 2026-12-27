import type { ClassifiedIntent, IntentClass } from "./router.ts";

/** A turn the classifier answered without a model reply and without any action. */
export type PlanResult = { kind: "reply"; text: string };

/** Shown to every client, so it names the one place that is offered the search. */
const FILE_SEARCH_HINT =
  'In a terminal, Nimbus can find files by name in your folders: nimbus ask "find files named *.md".';

const LOW_CONFIDENCE_REPLY: PlanResult = {
  kind: "reply",
  text: `I am not sure what you meant. ${FILE_SEARCH_HINT}`,
};

const UNKNOWN_INTENT_REPLY: PlanResult = {
  kind: "reply",
  text: `I cannot answer that one. ${FILE_SEARCH_HINT}`,
};

const NO_MOVE_REPLY: PlanResult = {
  kind: "reply",
  text: "Nimbus does not move or rename files.",
};

/** A file search is answered by `run-ask/file-search.ts`; one that reaches here was not offered it. */
const BUILTIN_INTENT_REPLIES: Record<IntentClass, PlanResult> = {
  file_search: UNKNOWN_INTENT_REPLY,
  file_organize: NO_MOVE_REPLY,
  unknown: UNKNOWN_INTENT_REPLY,
};

export function planFromIntent(classified: ClassifiedIntent): PlanResult {
  if (classified.confidence < 0.6) {
    return LOW_CONFIDENCE_REPLY;
  }
  return BUILTIN_INTENT_REPLIES[classified.intent];
}
