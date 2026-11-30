// Phase 8 S1d-1: the read-time service view behind `nimbus services`. Pure reads, nothing written.
//
// Sources (owner ruling P8-1, as they exist today): the declared `nimbus.toml` services (the `service`
// items of `declared-projection.ts`) decide a declared service's id, repos and existence; a
// `catalog-info.yaml` Component in a fetched repo (`repo_file`, S1b) gives the owner, system and
// lifecycle; failing a catalog-info owner, the catch-all rules of each bound repo's effective CODEOWNERS
// give the owners. Every owner carries its source.
//
// Matching (spec section 5 S1 Merge): a Component whose name equals a declared id is absorbed by that
// service wherever it lives (with a note when the service does not bind that repo); a repo's only
// Component is absorbed by the one declared service binding that repo, if exactly one does; every other
// Component is a catalog-only service named after it, and same-named ones merge. Ids are unique.

import type { Database } from "bun:sqlite";

import { parseCatalogInfo } from "./catalog-info.ts";
import {
  type CodeownersRule,
  effectiveCodeowners,
  ownersForPath,
  parseCodeowners,
} from "./codeowners.ts";
import { type RepoFileRow, readRepoFiles } from "./repo-file-store.ts";

export type ServiceSource = "nimbus.toml" | "catalog-info" | "CODEOWNERS";
export const SERVICE_SOURCES: readonly ServiceSource[] = [
  "nimbus.toml",
  "catalog-info",
  "CODEOWNERS",
];

export type Sourced<T> = { readonly value: T; readonly source: ServiceSource };

export type ServiceView = {
  readonly id: string;
  readonly declared: boolean;
  readonly sources: readonly ServiceSource[];
  /** Repo URNs (`github:acme/pay`). */
  readonly repos: readonly string[];
  readonly owners: readonly Sourced<string>[];
  readonly system: Sourced<string> | null;
  readonly lifecycle: Sourced<string> | null;
  /** `not fetched`: none of its repos has fetched files yet; `found`: one has a CODEOWNERS. */
  readonly codeowners: "found" | "none" | "not fetched";
  readonly notes: readonly string[];
};

type Draft = {
  id: string;
  declared: boolean;
  repos: string[];
  catalogOwners: string[];
  system: string | null;
  lifecycle: string | null;
  fromCatalog: boolean;
  notes: string[];
};

type RepoFacts = {
  readonly components: readonly {
    name: string;
    owner: string | null;
    system: string | null;
    lifecycle: string | null;
  }[];
  readonly errors: readonly string[];
  readonly fetched: boolean;
  readonly codeownersRules: readonly CodeownersRule[] | null;
};

const CATCH_ALL: ReadonlySet<string> = new Set(["*", "/*", "**", "/**", "/"]);

function pushNew<T>(list: T[], value: T): void {
  if (!list.includes(value)) list.push(value);
}

function declaredDrafts(db: Database): Map<string, Draft> {
  const rows = db
    .query(
      "SELECT external_id, metadata FROM item WHERE service = 'nimbus' AND type = 'service' ORDER BY external_id",
    )
    .all() as { external_id: string; metadata: string | null }[];
  const out = new Map<string, Draft>();
  for (const r of rows) {
    if (!r.external_id.startsWith("service:")) continue;
    const id = r.external_id.slice("service:".length);
    let repos: string[] = [];
    try {
      const raw = (JSON.parse(r.metadata ?? "{}") as Record<string, unknown>)["repos"];
      if (Array.isArray(raw)) repos = raw.filter((u): u is string => typeof u === "string");
    } catch {
      // An unreadable row still lists the service, with no repos.
    }
    out.set(id, {
      id,
      declared: true,
      repos,
      catalogOwners: [],
      system: null,
      lifecycle: null,
      fromCatalog: false,
      notes: [],
    });
  }
  return out;
}

function catalogFile(rows: readonly RepoFileRow[]): RepoFileRow | undefined {
  for (const path of ["catalog-info.yaml", "catalog-info.yml"]) {
    const row = rows.find((r) => r.path === path && r.status === "found" && r.content !== null);
    if (row !== undefined) return row;
  }
  return undefined;
}

function repoFacts(db: Database, urn: string): RepoFacts {
  const rows = readRepoFiles(db, urn);
  const provider = urn.slice(0, urn.indexOf(":"));
  const cat = catalogFile(rows);
  const parsed =
    cat?.content == null ? { entities: [], errors: [] } : parseCatalogInfo(cat.content);
  const owners =
    provider === "github" || provider === "gitlab"
      ? effectiveCodeowners(rows, provider)
      : undefined;
  return {
    components: parsed.entities
      .filter((e) => e.kind === "Component")
      .map((e) => ({ name: e.name, owner: e.owner, system: e.system, lifecycle: e.lifecycle })),
    errors: parsed.errors,
    fetched: rows.length > 0,
    codeownersRules: owners?.content == null ? null : parseCodeowners(owners.content).rules,
  };
}

/** Each section's last catch-all rule, unioned across sections (`ownersForPath` semantics). */
function catchAllOwners(rules: readonly CodeownersRule[]): readonly string[] {
  const catchAll = rules
    .filter((r) => CATCH_ALL.has(r.pattern))
    .map((r) => ({ ...r, pattern: "*" }));
  return ownersForPath(catchAll, "x") ?? [];
}

function absorb(d: Draft, c: RepoFacts["components"][number], urn: string): void {
  d.fromCatalog = true;
  if (!d.declared) pushNew(d.repos, urn);
  if (c.owner !== null) pushNew(d.catalogOwners, c.owner);
  d.system ??= c.system;
  d.lifecycle ??= c.lifecycle;
}

export function buildServiceViews(db: Database): ServiceView[] {
  const declared = declaredDrafts(db);
  const stored = db.query("SELECT DISTINCT repo_urn FROM repo_file").all() as {
    repo_urn: string;
  }[];
  const urns = new Set<string>();
  for (const d of declared.values()) for (const u of d.repos) urns.add(u);
  for (const r of stored) urns.add(r.repo_urn);
  const facts = new Map<string, RepoFacts>();
  for (const urn of [...urns].sort()) facts.set(urn, repoFacts(db, urn));

  const catalogOnly = new Map<string, Draft>();
  for (const [urn, f] of facts) {
    const binders = [...declared.values()].filter((d) => d.repos.includes(urn));
    for (const e of f.errors) for (const d of binders) d.notes.push(`${urn}: ${e}`);
    for (const c of f.components) {
      const id = c.name.toLowerCase();
      const named = declared.get(id);
      if (named !== undefined) {
        absorb(named, c, urn);
        if (!named.repos.includes(urn)) {
          named.notes.push(
            `catalog-info Component "${c.name}" found in ${urn}, which this service does not bind`,
          );
        }
        continue;
      }
      const lone = binders.length === 1 && f.components.length === 1 ? binders[0] : undefined;
      if (lone !== undefined) {
        absorb(lone, c, urn);
        continue;
      }
      let d = catalogOnly.get(id);
      if (d === undefined) {
        d = {
          id,
          declared: false,
          repos: [],
          catalogOwners: [],
          system: null,
          lifecycle: null,
          fromCatalog: true,
          notes: [],
        };
        catalogOnly.set(id, d);
      }
      absorb(d, c, urn);
    }
  }

  const views = [...declared.values(), ...catalogOnly.values()].map((d) => toView(d, facts));
  return views.sort((a, b) =>
    a.declared === b.declared ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.declared ? -1 : 1,
  );
}

function toView(d: Draft, facts: ReadonlyMap<string, RepoFacts>): ServiceView {
  const repoFactsOf = d.repos.map((u) => facts.get(u)).filter((f) => f !== undefined);
  const codeowners: ServiceView["codeowners"] = repoFactsOf.some((f) => f.codeownersRules !== null)
    ? "found"
    : repoFactsOf.some((f) => f.fetched)
      ? "none"
      : "not fetched";
  const sources: ServiceSource[] = d.declared ? ["nimbus.toml"] : [];
  if (d.fromCatalog) sources.push("catalog-info");
  let owners: Sourced<string>[] = d.catalogOwners.map((value) => ({
    value,
    source: "catalog-info",
  }));
  if (owners.length === 0) {
    const fromCodeowners: string[] = [];
    for (const f of repoFactsOf) {
      if (f.codeownersRules === null) continue;
      for (const o of catchAllOwners(f.codeownersRules)) pushNew(fromCodeowners, o);
    }
    owners = fromCodeowners.map((value) => ({ value, source: "CODEOWNERS" }));
    if (owners.length > 0) sources.push("CODEOWNERS");
  }
  return {
    id: d.id,
    declared: d.declared,
    sources,
    repos: d.repos,
    owners,
    system: d.system === null ? null : { value: d.system, source: "catalog-info" },
    lifecycle: d.lifecycle === null ? null : { value: d.lifecycle, source: "catalog-info" },
    codeowners,
    notes: d.notes,
  };
}

/** `group:default/payments-team` → `payments-team`; a `@handle` has no shorter name. */
function namePart(owner: string): string | null {
  if (owner.startsWith("@")) return null;
  const tail = owner.slice(owner.indexOf(":") + 1);
  return tail.slice(tail.lastIndexOf("/") + 1);
}

export function filterServiceViews(
  views: readonly ServiceView[],
  f: {
    readonly ownedBy?: string;
    readonly declared?: boolean;
    readonly source?: ServiceSource;
  },
): ServiceView[] {
  const q = f.ownedBy?.trim().toLowerCase();
  return views.filter((v) => {
    if (f.declared !== undefined && v.declared !== f.declared) return false;
    if (f.source !== undefined && !v.sources.includes(f.source)) return false;
    if (q === undefined) return true;
    return v.owners.some((o) => {
      const value = o.value.toLowerCase();
      return value === q || namePart(value) === q;
    });
  });
}
