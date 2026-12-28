import { stripComments } from "../lib.ts";
import { resolveMetadataKeys } from "./writer-emissions/metadata-keys.ts";
import {
  findObjectLiterals,
  type ObjectProp,
  parseTopLevelProps,
} from "./writer-emissions/object-literals.ts";
import { lineAt } from "./writer-emissions/source-scan.ts";
import { resolveStringValues } from "./writer-emissions/string-values.ts";

/**
 * One production WRITE site: an object literal, found anywhere in a connector (or the deployment
 * annotation path), that carries both a `service:` and a `type:` property — the shape every
 * `ctx.upsertItem({...})` call site (and every helper that builds and returns the object one of
 * those calls passes through) uses. This is the write-side counterpart to `read-sites.ts`'s
 * `ReadTriple`: Task 1.6 diffs the two to find a read predicate no writer ever emits.
 */
export type WriterEmission = {
  readonly service: string;
  readonly itemType: string;
  readonly metadataKeys: readonly string[];
  readonly file: string;
  readonly line: number;
};

/**
 * The only places a real item write can originate: the first-party connectors (one package,
 * bundled into the compiled binary — see `CLAUDE.md` § Subsystems) and the two non-connector
 * paths that also insert directly into `item`, `deployment/annotate.ts` and `clips/`.
 *
 * `index/item-store.ts` is deliberately NOT here (A3 Ruling R2): its own `mime_type`/
 * `size_bytes`/`parent_id`/`created_at` writes are reached only through `LocalIndex.upsert`, which
 * has no production caller, so crediting them would manufacture coverage for keys nothing writes.
 */
export const WRITER_INCLUDE: readonly string[] = [
  "packages/gateway/src/connectors/",
  "packages/gateway/src/deployment/annotate.ts",
  // `clip-ingest.ts` writes `nimbus:web_clip` through `upsertIndexedItem`.
  "packages/gateway/src/clips/",
];

/**
 * **This list is the one place the whole gate's correctness rests on a human decision no scanner
 * validates — read it that way, not as tidiness.**
 *
 * `packages/gateway/src/demo/corpus/acme.ts` writes a `github_actions:ci_run` whose `metadata` is
 * `{ conclusion, repo, headSha }` — including the `repo` key the REAL `github-actions-sync.ts`
 * does not write. If the demo corpus were in the writer corpus, the census would see `repo`
 * "emitted" for `ci_run`, conclude DORA's read of it is satisfied, and report that bug CLEAN. It
 * is not clean — `repo` has no production writer at all. Excluding `/demo/` is what keeps that
 * bug visible to Task 1.6 instead of papering over it with fixture data that merely resembles a
 * write. `/perf/`, `/agents/`, and `/test/fixtures/` are the same shape: synthetic or fixture data
 * that can carry a key production code never sets, manufacturing a false "this lane is covered."
 */
export const WRITER_EXCLUDE: readonly string[] = [
  "/demo/",
  "/perf/",
  "/agents/",
  "/test/fixtures/",
];

/**
 * Extracts every production write site in `contents`: every object literal carrying both a
 * `service:` and a `type:` property, with `service`/`type` resolved to their literal string
 * value(s) and `metadata:` resolved to its top-level key names. Callers select which files to pass
 * in using `WRITER_INCLUDE`/`WRITER_EXCLUDE` — this function does no path filtering of its own, it
 * only parses whatever `contents` it is given.
 *
 * Anything that cannot be resolved is recorded as `itemType: "__UNRESOLVED__"` rather than
 * dropped — an unresolved writer must stay visible in the artifact, never silently vanish from it.
 */
export function extractWriterEmissions(file: string, contents: string): readonly WriterEmission[] {
  const src = stripComments(contents);
  const out: WriterEmission[] = [];

  for (const literal of findObjectLiterals(src)) {
    const props = parseTopLevelProps(literal.body);
    const serviceProp = props.find((p) => p.key === "service");
    const typeProp = props.find((p) => p.key === "type");
    if (serviceProp === undefined || typeProp === undefined) {
      continue;
    }

    const serviceValues = resolveStringValues(propValueExpr(serviceProp), src);
    const itemTypeValues = resolveStringValues(propValueExpr(typeProp), src);
    const metadataProp = props.find((p) => p.key === "metadata");
    const metadataKeys =
      metadataProp === undefined
        ? []
        : resolveMetadataKeys(propValueExpr(metadataProp), src, literal.start);
    const line = lineAt(src, literal.start);

    for (const service of serviceValues) {
      for (const itemType of itemTypeValues) {
        out.push({ service, itemType, metadataKeys, file, line });
      }
    }
  }

  return out;
}

/** A shorthand prop's "value" is an identifier of the same name as the key (`{ service }` ≡ `{ service: service }`). */
function propValueExpr(prop: ObjectProp): string {
  return prop.valueText ?? prop.key;
}
