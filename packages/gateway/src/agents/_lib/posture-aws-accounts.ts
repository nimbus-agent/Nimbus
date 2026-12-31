// Whose a finding of AWS's own security services is. They know an account by its number, and not always by a name; a
// target can go by either, or by a Wiz project. Local index only.

import type { Database } from "bun:sqlite";

import { type CloudMatch, indexedAccounts } from "./posture-sources.ts";
import type { PostureScope } from "./posture-types.ts";

export type AwsAccounts = {
  /** What to call the account. */
  readonly nameOf: (id: string | null) => string;
  /** `unplaced`: the target names a Wiz project, or an account by a name, and this account has no known one. */
  readonly match: (id: string | null) => CloudMatch;
};

export function awsAccounts(db: Database, cloud: PostureScope["cloud"]): AwsAccounts {
  const names = new Map<string, string[]>();
  for (const { id, name } of indexedAccounts(db)) {
    if (id !== null && name !== null) names.set(id, [...(names.get(id) ?? []), name]);
  }
  const namesOf = (id: string | null): readonly string[] => names.get(id ?? "") ?? [];
  const nameOf = (id: string | null): string => namesOf(id)[0] ?? id ?? "account not known";
  if (typeof cloud === "string") return { nameOf, match: () => (cloud === "all" ? "in" : "out") };
  const fold = (s: string): string => (cloud.exact ? s : s.toLowerCase());
  const accounts = new Set(cloud.accounts.map(fold));
  const givenByName = cloud.accounts.some((a) => !/^\d{12}$/.test(a));
  return {
    nameOf,
    match: (id) => {
      if (id !== null && accounts.has(id)) return "in";
      if (namesOf(id).some((n) => accounts.has(fold(n)))) return "in";
      const inDoubt = id === null || (givenByName && namesOf(id).length === 0);
      return cloud.projects.length > 0 || inDoubt ? "unplaced" : "out";
    },
  };
}
