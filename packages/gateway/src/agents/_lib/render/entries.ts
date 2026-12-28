import { hardenedTitleLink } from "./text.ts";

/**
 * The fields an entry renderer reads, and nothing else.
 *
 * Structural rather than `ChangelogRow`, so `renderStandup` shares these two functions instead
 * of copying them. That sharing is the point: the hardening below is security-relevant and was
 * WRONG once already — the changelog PR shipped `--format slack|plain` with links unconverted
 * because the escaping here and the CLI's link regex disagreed about an escaped bracket, a seam
 * no per-file review saw. A second brief with its own copy is a second place for that to happen,
 * and the two row types differ only in a field neither function reads (`timeSource` /
 * `timeBasis`).
 */
export type RenderableEntry = {
  readonly title: string;
  readonly url: string | null;
  readonly atMs: number;
};

/**
 * One entry, its title linked by {@link hardenedTitleLink}.
 *
 * The time's `stamp` is injected because the right precision is a property of the WINDOW, not of the
 * renderer: a changelog over 7d wants the date, and a standup over 24h wants the time — every
 * entry in it would otherwise read `2026-09-12`, collapsing the ordering information the reader
 * came for into one indistinguishable value.
 */
function renderBriefEntry(r: RenderableEntry, tail: string): string {
  return `- ${hardenedTitleLink(r.title, r.url)} — ${tail}`;
}

/**
 * A category section, rendered whether or not it has entries.
 *
 * The empty case prints its heading and `_None in this window._` rather than being omitted:
 * a missing heading and an empty one say different things — "this changelog does not cover
 * deployments" versus "no deployment happened in this window" — and the reader cannot tell
 * them apart from an absence. The whole point of these briefs is that silence is never evidence.
 */
export function renderEntrySection<T extends RenderableEntry>(
  heading: string,
  rows: readonly T[],
  stamp: (ms: number) => string,
  opts: {
    /** Entries before a cap; a larger number than `rows` holds is said under them. */
    readonly total?: number;
    /** What stands after an entry's title instead of its time. */
    readonly tail?: (row: T) => string;
  } = {},
): string {
  const tail = opts.tail ?? ((r: T) => stamp(r.atMs));
  const body =
    rows.length === 0
      ? "_None in this window._"
      : rows.map((r) => renderBriefEntry(r, tail(r))).join("\n");
  const more = rows.length === 0 ? 0 : (opts.total ?? 0) - rows.length;
  // The empty line ends the list; without it Markdown joins the text to the last entry.
  const rest = more > 0 ? ["", `_and ${String(more)} more_`] : [];
  return ["", `## ${heading}`, "", body, ...rest].join("\n");
}
