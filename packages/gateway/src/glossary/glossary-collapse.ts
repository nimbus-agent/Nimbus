import type { GlossaryTerm } from "./glossary-types.ts";
import { separatorFoldedKey } from "./term-normalize.ts";

/**
 * Collapse consolidated terms that are the SAME term written two ways (`quick-ask` and
 * `Quick Ask`: both keys are lowercased, only the separator differs) into one row, for display.
 *
 * Read-side on purpose. The two rows are real `glossary_term` rows with their own history, a
 * manual term must keep its key, and a stored merge would have to pick a survivor for the search
 * projection too; none of that is needed to stop the reader seeing a term twice, and doing it on
 * read also covers rows a past pass already wrote. Nothing is written.
 *
 * Survivor: an owner-authored (`manual`) row, else the one with more documents, then the higher
 * score, then the smaller key. The survivor keeps its own definition, key and statistics (the two
 * rows' statistics are FTS counts over overlapping text, so summing them would double count); the
 * other surface forms are appended to its `synonyms` so the alternative spelling is still
 * discoverable.
 */
export function collapseSeparatorVariants(terms: readonly GlossaryTerm[]): GlossaryTerm[] {
  const groups = new Map<string, GlossaryTerm[]>();
  for (const t of terms) {
    const k = separatorFoldedKey(t.termKey);
    const g = groups.get(k);
    if (g === undefined) groups.set(k, [t]);
    else g.push(t);
  }
  const out: GlossaryTerm[] = [];
  for (const t of terms) {
    const group = groups.get(separatorFoldedKey(t.termKey));
    if (group === undefined) continue; // already emitted with its survivor
    groups.delete(separatorFoldedKey(t.termKey));
    out.push(group.length === 1 ? t : mergeGroup(group));
  }
  return out;
}

function rank(a: GlossaryTerm, b: GlossaryTerm): number {
  const manual = Number(b.definitionSource === "manual") - Number(a.definitionSource === "manual");
  if (manual !== 0) return manual;
  return b.docFreq - a.docFreq || b.score - a.score || a.termKey.localeCompare(b.termKey);
}

function mergeGroup(group: readonly GlossaryTerm[]): GlossaryTerm {
  const [winner, ...rest] = [...group].sort(rank);
  if (winner === undefined) throw new Error("collapseSeparatorVariants: empty group");
  const synonyms = [...winner.synonyms];
  for (const other of rest) {
    for (const form of [other.displayTerm, ...other.synonyms]) {
      if (form !== winner.displayTerm && !synonyms.includes(form)) synonyms.push(form);
    }
  }
  return { ...winner, synonyms };
}
