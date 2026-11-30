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
};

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

/** An entity, `undefined` for a Backstage kind the catalog does not use, or an error string. */
function entityOf(doc: Obj): CatalogEntity | string | undefined {
  const apiVersion = str(doc["apiVersion"]);
  const kind = str(doc["kind"]);
  if (apiVersion === null || !API_VERSIONS.has(apiVersion)) return "not a Backstage entity";
  if (kind === null || !KINDS.has(kind)) return undefined;
  const metadata = isObj(doc["metadata"]) ? doc["metadata"] : {};
  const name = str(metadata["name"]);
  if (name === null) return `${kind} without metadata.name`;
  const spec = isObj(doc["spec"]) ? doc["spec"] : {};
  const rawAnn = isObj(metadata["annotations"]) ? metadata["annotations"] : {};
  const annotations: Record<string, string> = {};
  for (const key of KEPT_ANNOTATIONS) {
    const v = str(rawAnn[key]);
    if (v !== null) annotations[key] = v;
  }
  return {
    kind,
    name,
    namespace: str(metadata["namespace"]) ?? "default",
    owner: str(spec["owner"]),
    system: str(spec["system"]),
    lifecycle: str(spec["lifecycle"]),
    type: str(spec["type"]),
    annotations,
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
    if (e === undefined) continue;
    if (typeof e === "string") errors.push(`catalog-info: ${e}`);
    else entities.push(e);
  }
  return { entities, errors };
}
