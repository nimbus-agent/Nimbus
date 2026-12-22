/** The glossary_term row and its mapping to the term the rest of the gateway sees. */

import type {
  CandidateForm,
  DefinitionSource,
  GlossarySource,
  GlossaryStatus,
  GlossaryTerm,
} from "../glossary-types.ts";

export type Row = {
  term_key: string;
  display_term: string;
  status: string;
  definition: string | null;
  definition_source: string | null;
  definition_local: number;
  doc_freq: number;
  service_spread: number;
  score: number;
  form: string;
  first_seen_at: number;
  last_seen_at: number;
  top_sources: string;
  synonyms: string;
  near_misses: string;
  consolidated_at: number | null;
  stats_verified_at: number;
  updated_at: number;
};

export function parseJsonArray<T>(raw: string): T[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

export function toTerm(r: Row): GlossaryTerm {
  return {
    termKey: r.term_key,
    displayTerm: r.display_term,
    status: r.status as GlossaryStatus,
    definition: r.definition,
    definitionSource: r.definition_source as DefinitionSource | null,
    definitionLocal: r.definition_local === 1,
    docFreq: r.doc_freq,
    serviceSpread: r.service_spread,
    score: r.score,
    form: r.form as CandidateForm,
    firstSeenAt: r.first_seen_at,
    lastSeenAt: r.last_seen_at,
    topSources: parseJsonArray<GlossarySource>(r.top_sources),
    synonyms: parseJsonArray<string>(r.synonyms),
    nearMisses: parseJsonArray<string>(r.near_misses),
    consolidatedAt: r.consolidated_at,
    statsVerifiedAt: r.stats_verified_at,
    updatedAt: r.updated_at,
  };
}
