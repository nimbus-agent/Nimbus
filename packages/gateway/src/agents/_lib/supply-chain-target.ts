// What `nimbus supply-chain <target>` names: a listed repository, a service with listed repositories, or one file of a
// latest release. Two meanings are refused, never guessed.
import type { Database } from "bun:sqlite";

import { buildServiceViews } from "../../servicecatalog/service-view.ts";
import { hardenedPlain } from "./render.ts";
import type { SupplyChainScope } from "./supply-chain-types.ts";

export const SUPPLY_CHAIN_MAX_PARTS = 5;
const CHOICES_SHOWN = 20;

export type SupplyChainTarget =
  | { readonly ok: true; readonly scope: SupplyChainScope }
  | { readonly ok: false; readonly message: string };

interface Meaning {
  readonly what: string;
  readonly scope: SupplyChainScope;
}

function serviceMeanings(db: Database, listed: readonly string[], target: string): Meaning[] {
  return buildServiceViews(db)
    .filter((v) => v.id.toLowerCase() === target.toLowerCase())
    .flatMap((view) => {
      const own = new Set(view.repos.map((r) => r.toLowerCase().replace(/^github:/, "")));
      const all = listed.filter((r) => own.has(r));
      const repos = all.slice(0, SUPPLY_CHAIN_MAX_PARTS);
      const leftOut = all.slice(SUPPLY_CHAIN_MAX_PARTS);
      return repos.length === 0
        ? []
        : [{ what: `service ${view.id}`, scope: { repos, file: null, leftOut } }];
    });
}

function fileMeanings(db: Database, listed: readonly string[], target: string): Meaning[] {
  const digest = /^sha256:([0-9a-f]{64})$/i.exec(target)?.[1]?.toLowerCase();
  const rows = db
    .query(
      `SELECT a.repo, a.name FROM sbom_artifact a
       JOIN supply_repo_state s ON s.repo = a.repo AND s.latest_release_tag = a.release_tag
       WHERE ${digest === undefined ? "a.name" : "a.sha256"} = ? ORDER BY a.repo, a.name`,
    )
    .all(digest ?? target) as { repo: string; name: string }[];
  return rows
    .filter((r) => listed.includes(r.repo))
    .map((r) => ({
      what: `${r.name} of ${r.repo}`,
      scope: { repos: [r.repo], file: r.name, leftOut: [] },
    }));
}

const some = (names: readonly string[]): string => {
  const shown = names.slice(0, CHOICES_SHOWN).map((n) => hardenedPlain(n, 120));
  const more = names.length - shown.length;
  const rest = more > 0 ? ` and ${String(more)} more` : "";
  return `${shown.join(", ")}${rest}`;
};

/** `listed` is `[supply_chain] repos`, in lower case. */
export function resolveSupplyChainTarget(
  db: Database,
  listed: readonly string[],
  target: string,
): SupplyChainTarget {
  if (listed.length === 0) {
    return {
      ok: false,
      message: 'no repository is listed: add [supply_chain] repos = ["owner/name"]',
    };
  }
  const repo = target.toLowerCase().replace(/^github:/, "");
  if (listed.includes(repo)) return { ok: true, scope: { repos: [repo], file: null, leftOut: [] } };
  const found = [...serviceMeanings(db, listed, target), ...fileMeanings(db, listed, target)];
  const [only, second] = found;
  if (only === undefined) {
    return {
      ok: false,
      message: `'${hardenedPlain(target)}' is not a listed repository, a service that has one, or a file of a latest release. Listed: ${some(listed)}`,
    };
  }
  if (second !== undefined) {
    return {
      ok: false,
      message: `'${hardenedPlain(target)}' names more than one thing: ${some(found.map((m) => m.what))}. Name the repository instead`,
    };
  }
  return { ok: true, scope: only.scope };
}
