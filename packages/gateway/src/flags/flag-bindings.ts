// The SQL shape of a `[ci.service.<id>] feature_flags` binding list, shared by `nimbus cost why`
// (`agents/_lib/cost-why-query.ts`) and `nimbus flags` (`flags/stale-flags.ts`). Expects the item
// table aliased as `i`.

import type { FeatureFlagBinding } from "../metrics/dora-config.ts";

/** One `(service AND external_id)` clause per binding: `<project>:<flag>`, or the `<project>:` prefix by `substr`, never `LIKE`. */
export function bindingClauses(bindings: readonly FeatureFlagBinding[]): {
  sql: string;
  params: (string | number)[];
} {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  for (const b of bindings) {
    if (b.flag === null) {
      const prefix = `${b.project}:`;
      clauses.push("(i.service = ? AND substr(i.external_id, 1, ?) = ?)");
      params.push(b.service, prefix.length, prefix);
    } else {
      clauses.push("(i.service = ? AND i.external_id = ?)");
      params.push(b.service, `${b.project}:${b.flag}`);
    }
  }
  return { sql: clauses.join(" OR "), params };
}
