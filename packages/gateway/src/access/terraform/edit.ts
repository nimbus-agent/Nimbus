/**
 * Takes entries out of a policy document in the text, then reads the new text again and proves it
 * says the old document without exactly those entries.
 */
import { policyDocumentHash, policyStatements } from "../../iam-policy/canonical.ts";
import { sha256HexEqualConstantTime } from "../../util/timing-safe-compare.ts";
import { type FoundPolicy, findPolicy, type SourceFile, type WantedPolicy } from "./find.ts";
import { type Item, type Literal, plainValue } from "./literal.ts";
import { DraftRefusal } from "./refusal.ts";

export interface RemovedEntry {
  readonly statement: number;
  readonly entry: string;
}

type Range = readonly [start: number, end: number];

const notEditable = (): DraftRefusal =>
  new DraftRefusal(
    "a statement with an unused entry is not a plain Allow with Action and Resource",
  );

const wholeUnused = (): DraftRefusal =>
  new DraftRefusal("nothing of this policy would be left: remove the whole policy by hand");

/** The entries to take out, lower case, by statement. */
function byStatement(removed: readonly RemovedEntry[]): ReadonlyMap<number, ReadonlySet<string>> {
  return new Map(
    [...new Set(removed.map((r) => r.statement))].map((statement) => [
      statement,
      new Set(removed.filter((r) => r.statement === statement).map((r) => r.entry.toLowerCase())),
    ]),
  );
}

/** The parts of the text that items take up: each with its comma, and no comma left before a `]`. */
function itemRanges(items: readonly Item[], gone: (item: Item) => boolean): readonly Range[] {
  const ranges: Range[] = items
    .filter(gone)
    .map((i) => [i.start, i.comma === undefined ? i.end : i.comma + 1]);
  const lastKept = items.findLast((i) => !gone(i));
  if (items.at(-1)?.comma === undefined && lastKept?.comma !== undefined) {
    ranges.push([lastKept.comma, lastKept.comma + 1]);
  }
  return ranges;
}

/** Joins ranges with only spaces between them. */
function joined(text: string, ranges: readonly Range[]): readonly Range[] {
  const out: Range[] = [];
  for (const range of [...ranges].sort((a, b) => a[0] - b[0])) {
    const before = out.at(-1);
    if (before !== undefined && /^[ \t]*$/.test(text.slice(before[1], range[0]))) {
      out[out.length - 1] = [before[0], range[1]];
    } else out.push(range);
  }
  return out;
}

/** The whole line when nothing else is on it; otherwise the spaces that would be left over. */
function tidy(text: string, [start, end]: Range): Range {
  let from = start;
  while (text[from - 1] === " " || text[from - 1] === "\t") from -= 1;
  let to = end;
  while (text[to] === " " || text[to] === "\t") to += 1;
  const lineBreak = /^\r?\n/.exec(text.slice(to, to + 2))?.[0];
  if (lineBreak === undefined) return [start, to];
  return from === 0 || text[from - 1] === "\n" ? [from, to + lineBreak.length] : [from, to];
}

/** What to cut in one statement, or `whole` when no action is left in it. */
function statementRanges(
  statement: Literal,
  entries: ReadonlySet<string>,
): readonly Range[] | "whole" {
  if (statement.kind !== "object") throw notEditable();
  const effect = statement.members.get("Effect");
  const action = statement.members.get("Action");
  const allows = effect?.kind === "scalar" && effect.value === "Allow";
  if (!allows || action === undefined || !statement.members.has("Resource")) throw notEditable();
  const gone = (value: Literal): boolean =>
    value.kind === "scalar" &&
    typeof value.value === "string" &&
    entries.has(value.value.toLowerCase());
  if (action.kind !== "list") {
    if (!gone(action)) throw notEditable();
    return "whole";
  }
  if (action.items.every((i) => gone(i.value))) return "whole";
  return itemRanges(action.items, (i) => gone(i.value));
}

function cuts(document: Literal, removed: readonly RemovedEntry[]): readonly Range[] {
  const wanted = byStatement(removed);
  const statements = document.kind === "object" ? document.members.get("Statement") : undefined;
  if (statements === undefined) throw notEditable();
  const items = statements.kind === "list" ? statements.items.map((i) => i.value) : [statements];
  const ranges: Range[] = [];
  const whole = new Set<Literal>();
  for (const [index, entries] of wanted) {
    const statement = items[index];
    if (statement === undefined) throw notEditable();
    const found = statementRanges(statement, entries);
    if (found === "whole") whole.add(statement);
    else ranges.push(...found);
  }
  if (whole.size === items.length) throw wholeUnused();
  if (whole.size > 0 && statements.kind === "list") {
    ranges.push(...itemRanges(statements.items, (i) => whole.has(i.value)));
  }
  return ranges;
}

/** The same change made to the document's value, to hold the new text against. */
export function documentWithout(document: unknown, removed: readonly RemovedEntry[]): unknown {
  const wanted = byStatement(removed);
  const statements = (policyStatements(document) ?? []).flatMap((statement, index) => {
    const entries = wanted.get(index);
    if (entries === undefined) return [statement];
    const actions = [statement["Action"]].flat();
    const kept = actions.filter((a) => typeof a !== "string" || !entries.has(a.toLowerCase()));
    return kept.length === 0 ? [] : [{ ...statement, Action: kept }];
  });
  return { ...(document as Readonly<Record<string, unknown>>), Statement: statements };
}

/** The file's new text. `found` must already be known to be the live policy. */
export function withoutEntries(
  found: FoundPolicy,
  removed: readonly RemovedEntry[],
  files: readonly SourceFile[],
  wanted: WantedPolicy,
): string {
  const { file, start, end, document } = found;
  let text = file.text;
  const ranges = joined(text, cuts(document, removed)).map((r) => tidy(file.text, r));
  for (const [from, to] of ranges.toReversed()) text = text.slice(0, from) + text.slice(to);

  const again = findPolicy(
    files.map((f) => (f.path === file.path ? { path: f.path, text } : f)),
    wanted,
  );
  const expected = policyDocumentHash(documentWithout(plainValue(document), removed));
  const got = policyDocumentHash(plainValue(again.document));
  const same =
    again.file.path === file.path &&
    again.start === start &&
    text.slice(0, start) === file.text.slice(0, start) &&
    text.slice(again.end) === file.text.slice(end) &&
    expected !== undefined &&
    got !== undefined &&
    sha256HexEqualConstantTime(got, expected);
  if (!same) throw new DraftRefusal("the edit did not check out, so nothing was drafted");
  return text;
}
