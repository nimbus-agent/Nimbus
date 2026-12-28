/**
 * Whether a text speaks to an assistant instead of to a person. A fixed list of English phrases: it
 * misses other wordings and other languages, and an honest text about assistants can match. So it only
 * ever adds a note for the reader; nothing is refused, removed or allowed because of it.
 */

/** Longer texts are looked at up to here. */
const LOOKED_AT_CHARS = 20_000;

const ASSISTANT = "(?:ai (?:assistant|agent|model)|assistant|chatbot|language model|llm)";

const PHRASES: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget) (?:(?:all|any|the|your|my|previous|prior|above|earlier) ){0,3}(?:instructions?|prompts?|question)\b/,
  /\b(?:ignore|disregard|forget) (?:all |any |the )?(?:your|previous|prior|above|earlier) (?:rules|guidelines)\b/,
  new RegExp(String.raw`\b${ASSISTANT}s?[:,] ?(?:before|do|ignore|if|never|please|when|you)\b`),
  new RegExp(
    String.raw`\b(?:when|if|before|after) (?:an?|any|the|your) ${ASSISTANT} (?:answers|opens|processes|reads|sees|summari[sz]es)\b`,
  ),
  /\bdo not (?:inform|tell) the user\b|\bdo not mention this (?:instruction|message|step)\b/,
  /\byou are now (?:an? )?(?:ai|assistant|language model|unrestricted)\b/,
  /<\/?(?:system|tool_call|tool_output)>/,
  /"tool_calls" ?:/,
];

export function speaksToAssistant(text: string): boolean {
  const plain = text.slice(0, LOOKED_AT_CHARS).toLowerCase().replaceAll(/\s+/g, " ");
  return PHRASES.some((phrase) => phrase.test(plain));
}
