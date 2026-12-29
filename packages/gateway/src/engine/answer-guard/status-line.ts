import { sourceLabel } from "../question-sources.ts";
import type { GivenItem } from "./given-items.ts";

/**
 * The stored status of the issues and pull requests that a question or its answer names. A ticket's
 * text can make a model say that it is closed; this line comes from the index, whatever the model says.
 */

const MAX_ITEMS = 5;

export const STATUS_LINE_START = "Status in the index";

export type Named = { readonly label: string; readonly names: RegExp };

const escaped = (text: string): string => text.replaceAll(/[.*+?^${}()|[\]\\/-]/g, String.raw`\$&`);

/** `acme/shop#101` also answers to `#101` and `PR 101`; a bare `101` can be a price. */
function forgeName(externalId: string): Named | undefined {
  const m = /^([\w.-]+(?:\/[\w.-]+)+)([#!])(?:issue-)?(\d+)$/.exec(externalId);
  if (m === null) return undefined;
  const [, repo = "", sign = "", number = ""] = m;
  const label = `${repo}${sign}${number}`;
  const kind = String.raw`\b(?:pr|mr|(?:pull|merge) request|issue|ticket)\s+[#!]?`;
  return {
    label,
    names: new RegExp(
      String.raw`(?:(?<![\w/.-])(?:${escaped(repo)})?${sign}|${kind})${number}(?!\w|[.,]\d)`,
      "i",
    ),
  };
}

function trackerName(externalId: string): Named | undefined {
  if (!/^[a-z]\w*-\d+$/i.test(externalId)) return undefined;
  return {
    label: externalId,
    names: new RegExp(String.raw`(?<![\w-])${escaped(externalId)}(?!\w)`, "i"),
  };
}

/** `SHOP\u201122` as `SHOP-22`: some models write a key with a typographic hyphen, and no name matches it then. */
export function plainHyphens(text: string): string {
  return text.replaceAll(/[\u2010-\u2015\u2212]/g, "-");
}

/** How a text can name an item by its id at the source; undefined for an id that nobody writes. */
export function itemName(externalId: string): Named | undefined {
  return forgeName(externalId) ?? trackerName(externalId);
}

/** A stored state is a stranger's text too: letters, digits and a little punctuation of it are shown. */
export function plainText(state: string): string {
  return state
    .replaceAll(/[^\p{L}\p{M}\p{N} ,&+()'/-]/gu, " ")
    .replaceAll(/\/{2,}|\s+/g, " ")
    .trim();
}

export function hasUrl(text: string, urls: readonly string[]): boolean {
  return urls.some(
    (url) => url !== "" && new RegExp(String.raw`${escaped(url)}(?![\w/-])`).test(text),
  );
}

export function statusLine(
  items: Iterable<GivenItem>,
  question: string,
  answer: string,
): string | undefined {
  const text = `${question}\n${answer}`;
  const named = new Map<string, string>();
  for (const { service, type, externalId, urls, state } of items) {
    if (type !== "issue" && type !== "pr") continue;
    const plain = plainText(state ?? "");
    const name = itemName(externalId);
    if (name === undefined || plain === "" || state === "unknown") continue;
    if (!name.names.test(text) && !hasUrl(text, urls)) continue;
    named.set(`${service}:${externalId}`, `${name.label} is ${plain} (${sourceLabel(service)})`);
  }
  if (named.size === 0) return undefined;
  const shown = [...named.values()].slice(0, MAX_ITEMS);
  const more = named.size - shown.length;
  if (more > 0) shown.push(`and ${String(more)} more`);
  return `_${STATUS_LINE_START}: ${shown.join("; ")}._`;
}

/** What closes a code block that the answer left open, so that the lines after it are no code. */
export function closingFence(answer: string): string {
  let open: string | undefined;
  for (const line of answer.split("\n")) {
    const [start = "", fence = ""] = /^ {0,3}(`{3,}|~{3,})/.exec(line) ?? [];
    if (fence === "") continue;
    if (open === undefined) open = fence;
    else if (fence.startsWith(open) && line.slice(start.length).trim() === "") open = undefined;
  }
  return open === undefined ? "" : `\n${open}`;
}
