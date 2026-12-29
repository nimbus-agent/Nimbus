const NOTICE = "The model returned no answer. Ask again, or ask in other words.";

/** What the model answered, or a sentence in place of nothing: an empty answer looks like a silent failure. */
export function answerOrNotice(text: string): string {
  return text.trim() === "" ? NOTICE : text;
}
