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
  /**
   * `found`: one of its repos has a CODEOWNERS; `none`: its repos were fetched and have none (or it
   * binds no repo); `fetch failed`: every fetch of its repos failed (the detail is a note); `not
   * fetched`: a GitHub/GitLab repo of it has no fetched files yet; `unsupported provider`: its repos are
   * all on providers whose files are not fetched (Bitbucket, ...). Never read the last three as unowned.
   */
  readonly codeowners: "found" | "none" | "fetch failed" | "not fetched" | "unsupported provider";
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
  readonly state: "ok" | "failed" | "absent" | "unsupported";
  readonly failDetail: string | null;
  readonly codeownersRules: readonly CodeownersRule[] | null;
  /** A CODEOWNERS the forge would read failed to fetch or was over the cap (S1b: no fallback past it). */
  readonly codeownersUnreadable: boolean;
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
    // Keyed by the exact declared id: two ids differing only by case are two services.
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

const CODEOWNERS_PATHS: ReadonlySet<string> = new Set([
  ".github/CODEOWNERS",
  "CODEOWNERS",
  "docs/CODEOWNERS",
  ".gitlab/CODEOWNERS",
]);

/** Some CODEOWNERS location holds an unreadable row (the caller has already found no effective file). */
function codeownersBlocked(rows: readonly RepoFileRow[]): boolean {
  return rows.some(
    (r) => CODEOWNERS_PATHS.has(r.path) && (r.status === "error" || r.status === "over_cap"),
  );
}

function catalogFile(rows: readonly RepoFileRow[]): RepoFileRow | undefined {
  for (const path of ["catalog-info.yaml", "catalog-info.yml"]) {
    const row = rows.find((r) => r.path === path && r.status === "found" && r.content !== null);
    if (row !== undefined) return row;
  }
  return undefined;
}

function fetchState(forge: string | null, rows: readonly RepoFileRow[]): RepoFacts["state"] {
  if (forge === null) return "unsupported";
  if (rows.length === 0) return "absent";
  if (rows.every((r) => r.status === "error")) return "failed";
  return "ok";
}

function repoFacts(db: Database, urn: string): RepoFacts {
  const rows = readRepoFiles(db, urn);
  const provider = urn.slice(0, urn.indexOf(":"));
  const cat = catalogFile(rows);
  const parsed =
    cat?.content == null ? { entities: [], errors: [] } : parseCatalogInfo(cat.content);
  const forge = provider === "github" || provider === "gitlab" ? provider : null;
  const owners = forge === null ? undefined : effectiveCodeowners(rows, forge);
  return {
    components: parsed.entities
      .filter((e) => e.kind === "Component")
      .map((e) => ({ name: e.name, owner: e.owner, system: e.system, lifecycle: e.lifecycle })),
    errors: parsed.errors,
    state: fetchState(forge, rows),
    failDetail: rows.find((r) => r.status === "error")?.detail ?? null,
    codeownersRules:
      forge === null || owners?.content == null
        ? null
        : parseCodeowners(owners.content, forge).rules,
    codeownersUnreadable: forge !== null && owners === undefined && codeownersBlocked(rows),
  };
}

/** Each section's last catch-all rule, unioned across sections (`ownersForPath` semantics). */
function catchAllOwners(rules: readonly CodeownersRule[]): readonly string[] {
  const catchAll = rules
    .filter((r) => CATCH_ALL.has(r.pattern))
    .map(({ glob: _glob, ...r }) => ({ ...r, pattern: "*" }));
  return ownersForPath(catchAll, "x") ?? [];
}

function absorb(d: Draft, c: RepoFacts["components"][number], urn: string): void {
  d.fromCatalog = true;
  if (!d.declared) pushNew(d.repos, urn);
  if (c.owner !== null) pushNew(d.catalogOwners, c.owner);
  d.system ??= c.system;
  d.lifecycle ??= c.lifecycle;
}

/** Code-unit order (the default `Array.prototype.sort` order), spelled out. */
function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function collectRepoFacts(
  db: Database,
  declared: ReadonlyMap<string, Draft>,
): Map<string, RepoFacts> {
  const stored = db.query("SELECT DISTINCT repo_urn FROM repo_file").all() as {
    repo_urn: string;
  }[];
  const urns = new Set<string>();
  for (const d of declared.values()) for (const u of d.repos) urns.add(u);
  for (const r of stored) urns.add(r.repo_urn);
  const facts = new Map<string, RepoFacts>();
  for (const urn of [...urns].sort(byCodeUnit)) facts.set(urn, repoFacts(db, urn));
  return facts;
}

function noteRepoProblems(f: RepoFacts, urn: string, binders: readonly Draft[]): void {
  for (const e of f.errors) for (const d of binders) d.notes.push(`${urn}: ${e}`);
  if (f.state === "failed") {
    for (const d of binders) d.notes.push(`${urn}: ${f.failDetail ?? "fetch failed"}`);
  }
}

function catalogOnlyDraft(catalogOnly: Map<string, Draft>, id: string): Draft {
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
  return d;
}

type ComponentPlacement = {
  declared: ReadonlyMap<string, Draft>;
  catalogOnly: Map<string, Draft>;
  binders: readonly Draft[];
  facts: RepoFacts;
  urn: string;
};

/** The declared service a Component name names: the exact id, else the one id equal ignoring case. */
function declaredByName(declared: ReadonlyMap<string, Draft>, name: string): Draft | undefined {
  const exact = declared.get(name);
  if (exact !== undefined) return exact;
  const want = name.toLowerCase();
  const matches = [...declared.values()].filter((d) => d.id.toLowerCase() === want);
  return matches.length === 1 ? matches[0] : undefined;
}

function placeComponent(c: RepoFacts["components"][number], p: ComponentPlacement): void {
  const { binders, facts: f, urn } = p;
  const id = c.name.toLowerCase();
  const named = declaredByName(p.declared, c.name);
  if (named !== undefined) {
    absorb(named, c, urn);
    if (!named.repos.includes(urn)) {
      named.notes.push(
        `catalog-info Component "${c.name}" found in ${urn}, which this service does not bind`,
      );
    }
    return;
  }
  const lone = binders.length === 1 && f.components.length === 1 ? binders[0] : undefined;
  if (lone !== undefined) {
    absorb(lone, c, urn);
    return;
  }
  absorb(catalogOnlyDraft(p.catalogOnly, id), c, urn);
}

function compareViews(a: ServiceView, b: ServiceView): number {
  if (a.declared !== b.declared) return a.declared ? -1 : 1;
  return byCodeUnit(a.id, b.id);
}

export function buildServiceViews(db: Database): ServiceView[] {
  const declared = declaredDrafts(db);
  const facts = collectRepoFacts(db, declared);

  const catalogOnly = new Map<string, Draft>();
  for (const [urn, f] of facts) {
    const binders = [...declared.values()].filter((d) => d.repos.includes(urn));
    noteRepoProblems(f, urn, binders);
    for (const c of f.components) {
      placeComponent(c, { declared, catalogOnly, binders, facts: f, urn });
    }
  }

  const views = [...declared.values(), ...catalogOnly.values()].map((d) => toView(d, facts));
  return views.sort(compareViews);
}

function codeownersState(repos: readonly RepoFacts[]): ServiceView["codeowners"] {
  if (repos.some((f) => f.codeownersRules !== null)) return "found";
  if (repos.some((f) => f.codeownersUnreadable)) return "fetch failed";
  // `none` only when every repo was fetched; one repo not yet fetched or failed is not "unowned".
  if (repos.every((f) => f.state === "ok")) return "none";
  if (repos.some((f) => f.state === "absent")) return "not fetched";
  if (repos.some((f) => f.state === "failed")) return "fetch failed";
  return "unsupported provider";
}

function toView(d: Draft, facts: ReadonlyMap<string, RepoFacts>): ServiceView {
  const repoFactsOf = d.repos.map((u) => facts.get(u)).filter((f) => f !== undefined);
  const codeowners = codeownersState(repoFactsOf);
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

/**
 * An owner in one comparable form: a CODEOWNERS `@handle` (or e-mail) as written; a Backstage entity
 * ref `[kind:][namespace/]name` expanded with Backstage's defaults for an owner (`group`, `default`),
 * so `payments-team`, `group:payments-team` and `group:default/payments-team` are one owner and
 * `user:default/payments-team` another. Lower-cased.
 */
function canonicalOwner(owner: string): string {
  const o = owner.trim().toLowerCase();
  if (o.startsWith("@") || o.includes("@")) return o;
  const colon = o.indexOf(":");
  const kind = colon < 0 ? "group" : o.slice(0, colon);
  const rest = colon < 0 ? o : o.slice(colon + 1);
  const slash = rest.indexOf("/");
  const namespace = slash < 0 ? "default" : rest.slice(0, slash);
  const name = slash < 0 ? rest : rest.slice(slash + 1);
  return `${kind}:${namespace}/${name}`;
}

export function filterServiceViews(
  views: readonly ServiceView[],
  f: {
    readonly ownedBy?: string;
    readonly declared?: boolean;
    readonly source?: ServiceSource;
  },
): ServiceView[] {
  const q = f.ownedBy === undefined ? undefined : canonicalOwner(f.ownedBy);
  return views.filter((v) => {
    if (f.declared !== undefined && v.declared !== f.declared) return false;
    if (f.source !== undefined && !v.sources.includes(f.source)) return false;
    if (q === undefined) return true;
    return v.owners.some((o) => canonicalOwner(o.value) === q);
  });
}
