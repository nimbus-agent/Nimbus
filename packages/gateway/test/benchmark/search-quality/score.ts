/** Scores search results against known answers. */

import type { Question, QuestionKind } from "./questions.ts";

/** Only the first ten results count: nobody reads further. */
export const TOP = 10;

export interface Ranked {
  readonly question: Question;
  /** Place of the first right answer, from 1; `null` when it is not in the first ten. */
  readonly rank: number | null;
}

export interface Score {
  readonly questions: number;
  /** Mean of 1/place of the first right answer (MRR@10): 1 is always first, 0 is never found. */
  readonly mrr: number;
  readonly first: number;
  readonly found: number;
}

export function isAnswer(question: Question, title: string): boolean {
  const own = title.replace(/^Review: /, "");
  return question.answers.some((a) => own.startsWith(a));
}

export function rankOf(question: Question, titles: readonly string[]): Ranked {
  const at = titles.slice(0, TOP).findIndex((t) => isAnswer(question, t));
  return { question, rank: at < 0 ? null : at + 1 };
}

export function score(ranked: readonly Ranked[]): Score {
  const n = ranked.length;
  const sum = ranked.reduce((s, r) => s + (r.rank === null ? 0 : 1 / r.rank), 0);
  return {
    questions: n,
    mrr: n === 0 ? 0 : sum / n,
    first: ranked.filter((r) => r.rank === 1).length,
    found: ranked.filter((r) => r.rank !== null).length,
  };
}

export function ofKind(ranked: readonly Ranked[], kind: QuestionKind): Ranked[] {
  return ranked.filter((r) => r.question.kind === kind);
}
