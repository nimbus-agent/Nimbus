import type { Database } from "bun:sqlite";
import { type QuestionSources, questionSources } from "../question-sources.ts";

/** The sources a turn is limited to, checked against what the index holds. */
export type SourceScope = QuestionSources & {
  /** Named sources that hold no item. */
  readonly missing: readonly string[];
};

export function sourceScopeFor(
  db: Database | undefined,
  question: string,
): SourceScope | undefined {
  const named = db === undefined ? undefined : questionSources(question);
  if (db === undefined || named === undefined) return undefined;
  const holds = db.query("SELECT 1 FROM item WHERE service = ? LIMIT 1");
  return { ...named, missing: named.services.filter((s) => holds.get(s) === null) };
}

/** What was found inside the limit. `all-sources`: nothing, so a preferred limit was dropped. */
export type ScopeOutcome = "items" | "nothing" | "all-sources";

/** The gateway's own sentence about the limit; undefined when a preferred one was simply kept. */
export function sourceScopeLine(scope: SourceScope, outcome: ScopeOutcome): string | undefined {
  const names = scope.labels.join(" or ");
  if (outcome === "all-sources") return `_No ${names} item matched, so all sources were searched._`;
  if (!scope.strict) return undefined;
  if (outcome === "items")
    return `_Only ${names} items were used, because the question asks for that._`;
  return scope.missing.length === scope.services.length
    ? `_Nimbus holds nothing from ${names} yet, and no other source was used._`
    : `_No ${names} item matched, and no other source was used, because the question asks for that._`;
}
