/**
 * The sections of a documentation page, addressed the way GitHub addresses them.
 *
 * A link to `page.md#section` still opens after the heading was renamed or moved to another page: the reader lands at the
 * top and nobody is told. The path check cannot see that, and lychee (`lychee.toml`) does not look at sections either.
 */

const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;

/** The text with every fenced code block blanked; each line keeps its number. */
export function blankFences(text: string): string {
  let open: string | undefined;
  return text
    .split("\n")
    .map((line) => {
      const [, mark, rest] = FENCE.exec(line) ?? [];
      if (open === undefined) {
        if (mark === undefined) return line;
        open = mark;
      } else if (mark?.startsWith(open) && rest?.trim() === "") {
        open = undefined;
      }
      return "";
    })
    .join("\n");
}

/** The text without its HTML tags. Cut at each `<`, so that no piece of a tag can form a new one. */
function withoutTags(text: string): string {
  const [before = "", ...rest] = text.split("<");
  return before + rest.map((piece) => piece.slice(piece.indexOf(">") + 1)).join("");
}

/** A heading's address: its visible text in lower case, spaces as hyphens, punctuation dropped. */
export function sectionSlug(heading: string): string {
  const linksAsText = heading.replace(/!?\[((?:`[^`]*`|[^\]`])*)\]\([^)]*\)/g, "$1");
  const visible = linksAsText
    .split(/(`[^`]*`)/)
    .map((part) => (part.startsWith("`") ? part : withoutTags(part)))
    .join("");
  return visible
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
    .replaceAll(" ", "-");
}

/** Every section of a page: its address and the heading it belongs to (empty for an `<a id="…">`). */
export function pageSections(text: string): ReadonlyMap<string, string> {
  const prose = blankFences(text);
  const sections = new Map<string, string>();
  const repeats = new Map<string, number>();
  for (const line of prose.split("\n")) {
    const heading = /^#{1,6} (.*)$/.exec(line)?.[1];
    if (heading === undefined) continue;
    const base = sectionSlug(heading);
    let slug = base;
    while (sections.has(slug)) {
      const n = (repeats.get(base) ?? 0) + 1;
      repeats.set(base, n);
      slug = `${base}-${n}`;
    }
    sections.set(slug, heading);
  }
  for (const [, id = ""] of prose.matchAll(/<a id="([^"]+)"/g))
    sections.set(id, sections.get(id) ?? "");
  return sections;
}
