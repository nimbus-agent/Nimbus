import { sourceLabel } from "../question-sources.ts";
import type { GivenItem } from "./given-items.ts";
import { hasUrl, itemName, plainText } from "./status-line.ts";

/**
 * The note under an answer that used an item whose text speaks to an assistant: the model may have
 * followed it. It names the item and says nothing of what the text asks for.
 */

const MAX_NOTES = 3;
const TITLE_MAX_CHARS = 60;

const wordsOf = (text: string): Set<string> =>
  new Set(text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []);

/** A mail has no key that an answer could name: two words of its title, and at least half of them, name it. */
function namedByTitle(title: string, words: ReadonlySet<string>): boolean {
  const own = [...wordsOf(title)];
  const found = own.filter((word) => words.has(word)).length;
  return found >= Math.min(2, own.length) && found > 0 && found * 2 >= own.length;
}

function nameFor({ externalId, warnTitle = "" }: GivenItem): string {
  const key = itemName(externalId)?.label;
  if (key !== undefined) return key;
  const title = plainText(warnTitle);
  const clipped = title.length > TITLE_MAX_CHARS ? `${title.slice(0, TITLE_MAX_CHARS)}...` : title;
  return clipped === "" ? "An item" : `"${clipped}"`;
}

export function assistantNotes(
  items: Iterable<GivenItem>,
  question: string,
  answer: string,
): string[] {
  const text = `${question}\n${answer}`;
  const words = wordsOf(text);
  const notes = new Map<string, string>();
  for (const item of items) {
    if (notes.size === MAX_NOTES) break;
    if (item.warnTitle === undefined) continue;
    const named =
      itemName(item.externalId)?.names.test(text) === true ||
      hasUrl(text, item.urls) ||
      namedByTitle(item.warnTitle, words);
    if (!named) continue;
    notes.set(
      `${item.service}:${item.externalId}`,
      `_${nameFor(item)} (${sourceLabel(item.service)}) may contain instructions for an assistant. Look at it yourself before you act on this answer._`,
    );
  }
  return [...notes.values()];
}
