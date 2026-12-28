import { CONNECTOR_CATALOG_META } from "../catalog/connector-catalog-meta.ts";
import { maskQuoted } from "./quoted-text.ts";

/**
 * Which sources a question limits itself to: "only GitLab", "what is open on GitLab?".
 *
 * A source can also be what the question is ABOUT ("why did the Sentry webhook fail?"), so a name alone limits
 * nothing. It counts after `on`, `in`, `from` or `at` (preferred: searched first), or next to `only` (strict: nothing
 * else is used). A miss costs the limit and nothing more; a wrong limit hides the answer, so every doubt is a miss.
 */
export type QuestionSources = {
  /** Every source named as a limit, in the order named. */
  readonly services: readonly string[];
  /** Their display names, in the same order. */
  readonly labels: readonly string[];
  readonly strict: boolean;
  /** The question without the words that set the limit. */
  readonly rest: string;
};

/** Names that are no English words, so they count in lower case too. Any other needs its capital letter. */
const PLAIN_NAMES: ReadonlySet<string> = new Set([
  "github",
  "github actions",
  "gitlab",
  "bitbucket",
  "jira",
  "gmail",
  "confluence",
  "pagerduty",
  "datadog",
  "circleci",
  "kubernetes",
  "onedrive",
  "google drive",
  "google calendar",
  "monday.com",
]);

/** Service ids that are no name for the source: "Monday" is a day. Only "monday.com" names it. */
const IDS_THAT_ARE_NOT_NAMES: ReadonlySet<string> = new Set(["monday"]);

type Source = { readonly service: string; readonly label: string };

const SOURCE_BY_NAME: ReadonlyMap<string, Source> = new Map(
  Object.entries(CONNECTOR_CATALOG_META).flatMap(([service, { displayName: label }]) => {
    const source = { service, label };
    const byLabel: [string, Source] = [label.toLowerCase(), source];
    return IDS_THAT_ARE_NOT_NAMES.has(service)
      ? [byLabel]
      : [[service.replaceAll("_", " "), source] as [string, Source], byLabel];
  }),
);

/** Whether a single word is the name of a source: `GitHub`, `PagerDuty`. */
export function isSourceName(word: string): boolean {
  return SOURCE_BY_NAME.has(word.toLowerCase());
}

/** The name of a source as people write it (`GitHub`); its id when it has none. */
export function sourceLabel(service: string): string {
  const meta = new Map(Object.entries(CONNECTOR_CATALOG_META)).get(service);
  return meta?.displayName ?? service;
}

const escaped = (name: string): string => name.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

// Longest first, so "GitHub Actions" is never read as "GitHub". Not inside a path, an address or a longer word.
const ANY_NAME = new RegExp(
  String.raw`(?<![\w/.@-])(?:${[...SOURCE_BY_NAME.keys()]
    .toSorted((a, b) => b.length - a.length)
    .map(escaped)
    .join("|")})(?![\w/@-]|\.\w)`,
  "gi",
);

const FILLER = String.raw`(?:(?:on|in|from|at|for|the|our|my|use|using|used|show|list|search|check|read|look|me|with)\s+){0,3}`;
const NEGATED = new RegExp(
  String.raw`(?:\bnot|n't|\bexcept|\bwithout|\bexcluding|\bexclude|\bother than|\bbesides|\bignore)\s+${FILLER}(?:(?:only|just|nothing but|exclusively)\s+)?${FILLER}$`,
  "i",
);
const ONLY_BEFORE = new RegExp(
  String.raw`\b(?:only|just|nothing but|exclusively)\s+${FILLER}$`,
  "i",
);
const ONLY_AFTER = /^\s+only(?=\s*(?:$|[.,;:!?)]))/i;
/** "Use GitLab only to find ...". Without a verb before it, "GitLab only for ..." may be a statement. */
const ONLY_THEN_MORE = /^\s+only(?=\s+(?:to|for|and|when|please)\b)/i;
const VERB_FOR_PLACE = new RegExp(
  String.raw`\b(?:use|using|search|check|read|look)\s+${FILLER}$`,
  "i",
);
/** What asks for the limit and is no search word: "search only GitLab for ...". */
const VERB_BEFORE = /\b(?:please\s+)?(?:use|using|search|check|read|look)\s+$/i;
const PLACE_BEFORE = /\b(?:on|in|from|at)\s+(?:(?:the|our|my)\s+)?$/i;
const TIED = /^(?:,|&|(?:, ?)?(?:and|or))(?: (?:on|in|from|at))?$/i;

type Mention = Source & { readonly start: number; readonly end: number };

function mentionsIn(text: string): Mention[] {
  return [...text.matchAll(ANY_NAME)].flatMap((m) => {
    const name = m[0].toLowerCase();
    const source = SOURCE_BY_NAME.get(name);
    if (source === undefined) return [];
    const capital = m[0] === source.label || /^[A-Z]/.test(m[0]);
    if (!capital && !PLAIN_NAMES.has(name)) return [];
    return [{ ...source, start: m.index, end: m.index + m[0].length }];
  });
}

/** Whether `next` belongs to the same limit as `prev`: "GitLab and Jira", "from GitHub to GitLab". */
function tied(text: string, prev: Mention, next: Mention): boolean {
  const between = text.slice(prev.end, next.start).replaceAll(/\s+/g, " ").trim();
  if (TIED.test(between)) return true;
  return between.toLowerCase() === "to" && /\bfrom\s+$/i.test(text.slice(0, prev.start));
}

type Group = {
  readonly mentions: Mention[];
  readonly strict: boolean;
  readonly start: number;
  readonly end: number;
};

/** The mentions as limits: tied ones together, and only those that `only` or a place word makes one. */
function limitsIn(text: string): Group[] {
  const chains: Mention[][] = [];
  for (const m of mentionsIn(text)) {
    const chain = chains.at(-1);
    const prev = chain?.at(-1);
    if (chain !== undefined && prev !== undefined && tied(text, prev, m)) chain.push(m);
    else chains.push([m]);
  }
  return chains.flatMap((mentions) => {
    const first = mentions[0];
    const last = mentions.at(-1);
    if (first === undefined || last === undefined) return [];
    const before = text.slice(0, first.start);
    if (NEGATED.test(before)) return [];
    const only = ONLY_BEFORE.exec(before);
    const rest = text.slice(last.end);
    const after =
      ONLY_AFTER.exec(rest) ?? (VERB_FOR_PLACE.test(before) ? ONLY_THEN_MORE.exec(rest) : null);
    const place = PLACE_BEFORE.exec(before);
    if (only === null && after === null && place === null) return [];
    const strict = only !== null || after !== null;
    const start = only?.index ?? place?.index ?? first.start;
    const verb = strict ? VERB_BEFORE.exec(text.slice(0, start)) : null;
    return [
      {
        mentions,
        strict,
        start: verb?.index ?? start,
        end: last.end + (after?.[0].length ?? 0),
      },
    ];
  });
}

export function questionSources(question: string): QuestionSources | undefined {
  // Quoted text is what to look for, never where.
  const text = maskQuoted(question);
  const all = limitsIn(text);
  const strict = all.some((g) => g.strict);
  const used = strict ? all.filter((g) => g.strict) : all;
  if (used.length === 0) return undefined;
  const sources = new Map(used.flatMap((g) => g.mentions).map((m) => [m.service, m.label]));
  // A second limit on the same sources ("on GitLab? Use only GitLab.") goes with the first.
  const cut = all.filter((g) => g.mentions.every((m) => sources.has(m.service)));
  let rest = question;
  for (const g of cut.toReversed()) rest = `${rest.slice(0, g.start)} ${rest.slice(g.end)}`;
  return {
    services: [...sources.keys()],
    labels: [...sources.values()],
    strict,
    rest: rest.replaceAll(/\s+/g, " ").trim(),
  };
}
