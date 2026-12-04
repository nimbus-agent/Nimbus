// Phase 8 S1b: Backstage `catalog-info.yaml` parsing (the shared entity parser of spec section 5 S1).
// Pure.
//
// `js-yaml` `loadAll` with the plain `CORE_SCHEMA` (no custom tags, so `!!js/function` is an error,
// never code). At most 100 documents are read. Only `backstage.io/v1alpha1|v1beta1` entities of the
// kinds the catalog uses are kept, with only the annotations later slices read; a PagerDuty
// integration key is never kept. Every failure, a stack overflow on deep nesting included, is an
// entry in `errors`, never a throw into the sync.

import { CORE_SCHEMA, loadAll } from "js-yaml";

export type CatalogEntity = {
  readonly kind: string;
  readonly name: string;
  readonly namespace: string;
  readonly owner: string | null;
  readonly system: string | null;
  readonly lifecycle: string | null;
  readonly type: string | null;
  readonly annotations: Readonly<Record<string, string>>;
  /** Repo URNs (`github:<o>/<r>`, `gitlab:<group>/…/<project>`) the annotations name, deduplicated. */
  readonly repos: readonly string[];
};

export type EntityOutcome =
  | { readonly kind: "entity"; readonly entity: CatalogEntity }
  | { readonly kind: "ignored" }
  | { readonly kind: "error"; readonly error: string };

const MAX_DOCUMENTS = 100;
const API_VERSIONS: ReadonlySet<string> = new Set([
  "backstage.io/v1alpha1",
  "backstage.io/v1beta1",
]);
const KINDS: ReadonlySet<string> = new Set(["Component", "API", "System", "Resource", "Group"]);
const KEPT_ANNOTATIONS: readonly string[] = [
  "github.com/project-slug",
  "gitlab.com/project-slug",
  "backstage.io/source-location",
  "pagerduty.com/service-id",
  "datadoghq.com/dashboard-url",
  "grafana/dashboard-selector",
];

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

const SLUG = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;
/** A GitHub repository is exactly `<owner>/<name>`, and these first segments are pages, not owners. */
const GITHUB_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_NON_OWNERS: ReadonlySet<string> = new Set([
  "orgs",
  "enterprises",
  "settings",
  "sponsors",
  "marketplace",
  "apps",
  "topics",
]);

function githubUrn(slug: string): string | null {
  const owner = slug.split("/")[0] ?? "";
  return GITHUB_SLUG.test(slug) && !GITHUB_NON_OWNERS.has(owner) ? `github:${slug}` : null;
}

/** `url:https://github.com/<o>/<r>/…` or `url:https://gitlab.com/<group>/…/<project>/-/…` → a repo URN. */
function repoFromSourceLocation(loc: string): string | null {
  const url = loc.startsWith("url:") ? loc.slice(4) : loc;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const parts = u.pathname.split("/").filter((p) => p !== "");
  if (u.hostname === "github.com" && parts.length >= 2) {
    return githubUrn(`${parts[0] as string}/${(parts[1] as string).replace(/\.git$/, "")}`);
  }
  if (u.hostname === "gitlab.com") {
    const end = parts.indexOf("-");
    const path = (end < 0 ? parts : parts.slice(0, end)).join("/").replace(/\.git$/, "");
    return SLUG.test(path) ? `gitlab:${path}` : null;
  }
  return null;
}

function reposOf(annotations: Readonly<Record<string, string>>): string[] {
  const out: string[] = [];
  const add = (urn: string | null): void => {
    if (urn !== null && !out.includes(urn)) out.push(urn);
  };
  const gh = annotations["github.com/project-slug"];
  const ghUrn = gh === undefined ? null : githubUrn(gh);
  if (ghUrn !== null) add(ghUrn);
  const gl = annotations["gitlab.com/project-slug"];
  if (gl !== undefined && SLUG.test(gl)) add(`gitlab:${gl}`);
  const loc = annotations["backstage.io/source-location"];
  if (loc !== undefined) add(repoFromSourceLocation(loc));
  return out;
}

/**
 * One Backstage entity, from a `catalog-info.yaml` document or the catalog API: kept, ignored (a kind
 * the catalog does not use), or an error.
 */
export function entityOf(raw: unknown): EntityOutcome {
  if (!isObj(raw)) return { kind: "error", error: "not an object" };
  const doc = raw;
  const apiVersion = str(doc["apiVersion"]);
  const kind = str(doc["kind"]);
  if (apiVersion === null || !API_VERSIONS.has(apiVersion)) {
    return { kind: "error", error: "not a Backstage entity" };
  }
  if (kind === null || !KINDS.has(kind)) return { kind: "ignored" };
  const metadata = isObj(doc["metadata"]) ? doc["metadata"] : {};
  const name = str(metadata["name"]);
  if (name === null) return { kind: "error", error: `${kind} without metadata.name` };
  const spec = isObj(doc["spec"]) ? doc["spec"] : {};
  const rawAnn = isObj(metadata["annotations"]) ? metadata["annotations"] : {};
  const annotations: Record<string, string> = {};
  for (const key of KEPT_ANNOTATIONS) {
    const v = str(rawAnn[key]);
    if (v !== null) annotations[key] = v;
  }
  return {
    kind: "entity",
    entity: {
      kind,
      name,
      namespace: str(metadata["namespace"]) ?? "default",
      owner: str(spec["owner"]),
      system: str(spec["system"]),
      lifecycle: str(spec["lifecycle"]),
      type: str(spec["type"]),
      annotations,
      repos: reposOf(annotations),
    },
  };
}

export function parseCatalogInfo(text: string): { entities: CatalogEntity[]; errors: string[] } {
  const errors: string[] = [];
  let docs: unknown[];
  try {
    docs = loadAll(text, null, { schema: CORE_SCHEMA });
  } catch (e: unknown) {
    const what = e instanceof RangeError ? "too deeply nested" : "not valid YAML";
    return { entities: [], errors: [`catalog-info: ${what}`] };
  }
  if (docs.length > MAX_DOCUMENTS) {
    errors.push(`catalog-info: only the first ${String(MAX_DOCUMENTS)} documents are read`);
    docs = docs.slice(0, MAX_DOCUMENTS);
  }
  const entities: CatalogEntity[] = [];
  for (const doc of docs) {
    if (!isObj(doc)) continue;
    const e = entityOf(doc);
    if (e.kind === "error") errors.push(`catalog-info: ${e.error}`);
    else if (e.kind === "entity") entities.push(e.entity);
  }
  return { entities, errors };
}
