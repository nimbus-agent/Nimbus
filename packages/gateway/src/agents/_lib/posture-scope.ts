// What `nimbus posture <target>` means: a declared target, else a cloud account on an indexed Wiz issue, else the connected
// cluster's context, else (no name) everything. Resolved by the IPC handler before the brief starts, so an unknown name is
// refused up front instead of ranking nothing.

import type { Database } from "bun:sqlite";

import type { PostureTarget } from "../../config/posture-toml.ts";
import { compareCodeUnits } from "../../security/findings/normalize.ts";
import { indexedAccounts, indexedClusters } from "./posture-sources.ts";
import type { PostureScope } from "./posture-types.ts";
import { hardenedPlain } from "./render/text.ts";

const KNOWN_NAMES_SHOWN = 10;

export type ResolvedPostureScope =
  | { readonly ok: true; readonly scope: PostureScope }
  | { readonly ok: false; readonly message: string };

type Picked = { readonly hit: string } | { readonly ambiguous: readonly string[] } | undefined;

/** The exact name, else the only one equal but for case. */
function pick(names: readonly string[], wanted: string): Picked {
  if (names.includes(wanted)) return { hit: wanted };
  const folded = wanted.toLowerCase();
  const like = [...new Set(names)].filter((n) => n.toLowerCase() === folded);
  const [first] = like;
  if (first === undefined) return undefined;
  return like.length === 1 ? { hit: first } : { ambiguous: like };
}

function targetScope(t: PostureTarget): PostureScope {
  const cloud = t.accounts.length + t.wizProjects.length > 0;
  return {
    kind: "target",
    name: t.id,
    cloud: cloud ? { accounts: t.accounts, projects: t.wizProjects, exact: false } : "none",
    cluster: t.cluster,
    repos: t.repos,
    criticality: t.criticality,
  };
}

const NOTHING = { cloud: "none", cluster: false, repos: [], criticality: null } as const;

export function resolvePostureScope(
  db: Database,
  targets: readonly PostureTarget[],
  wanted: string | undefined,
): ResolvedPostureScope {
  if (wanted === undefined) {
    const repos = [...new Set(targets.flatMap((t) => t.repos))].sort(compareCodeUnits);
    return {
      ok: true,
      scope: { kind: "all", name: null, cloud: "all", cluster: true, repos, criticality: null },
    };
  }
  const accounts = indexedAccounts(db).flatMap((a) => [a.id, a.name].filter((v) => v !== null));
  const clusters = indexedClusters(db);
  const steps: readonly [readonly string[], (hit: string) => PostureScope | undefined][] = [
    [
      targets.map((t) => t.id),
      (hit) => {
        const t = targets.find((x) => x.id === hit);
        return t === undefined ? undefined : targetScope(t);
      },
    ],
    [
      accounts,
      (hit) => ({
        ...NOTHING,
        kind: "account",
        name: hit,
        cloud: { accounts: [hit], projects: [], exact: true },
      }),
    ],
    [clusters, (hit) => ({ ...NOTHING, kind: "cluster", name: hit, cluster: true })],
  ];
  for (const [names, scopeOf] of steps) {
    const picked = pick(names, wanted);
    if (picked === undefined) continue;
    if ("ambiguous" in picked) {
      const which = picked.ambiguous.map((n) => hardenedPlain(n)).join(", ");
      return {
        ok: false,
        message: `'${hardenedPlain(wanted)}' matches more than one name: ${which}`,
      };
    }
    const scope = scopeOf(picked.hit);
    if (scope !== undefined) return { ok: true, scope };
  }
  const known = [...new Set(steps.flatMap(([names]) => names))];
  const shown = known.slice(0, KNOWN_NAMES_SHOWN).map((n) => hardenedPlain(n));
  const more =
    known.length > shown.length ? `, and ${String(known.length - shown.length)} more` : "";
  const hint =
    known.length === 0
      ? "nothing is known yet: declare a [posture.target.<id>], or connect Wiz or Kubernetes"
      : `known: ${shown.join(", ")}${more}`;
  return {
    ok: false,
    message: `'${hardenedPlain(wanted)}' is not a declared target, an indexed cloud account or the connected cluster (${hint})`,
  };
}
