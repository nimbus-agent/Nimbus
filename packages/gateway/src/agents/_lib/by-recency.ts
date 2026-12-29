import { codeUnitCompare } from "../../util/code-unit-compare.ts";

/**
 * Newest first, ties broken by `id`.
 *
 * The tiebreak is not cosmetic: a brief keeps the FIRST rows of each category, so where more rows than that share
 * a timestamp (a bulk backfill, a burst of messages, a batch of deploys), SQLite's unspecified `SELECT` order would
 * decide which entries a reader sees, and two runs over an unchanged index could list different ones.
 * `nimbus fleet digest` compares `findings_json` between runs to report what moved, so that would surface as a
 * fabricated change. `codeUnitCompare`, never `localeCompare`: the latter would order the same index differently
 * on two machines.
 */
export function byRecencyThenId(
  a: { readonly atMs: number; readonly id: string },
  b: { readonly atMs: number; readonly id: string },
): number {
  return b.atMs - a.atMs || codeUnitCompare(a.id, b.id);
}
