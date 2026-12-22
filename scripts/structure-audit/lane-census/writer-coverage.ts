/**
 * What the writers emit, and whether a read in a given scope is covered by all of them.
 *
 * **The matching rule this file owns:** a metadata key is matched against the `type` it was read
 * *beside* — the type predicate(s) found in the same SQL string literal — never against a global
 * pool of every type any writer happens to emit that key under. Global matching is a hole big
 * enough to swallow the original bug this whole gate exists to catch: a writer emitting `parent_key`
 * under `issue` would make a `pr`-scoped read of `parent_key` look satisfied, the same cross-context
 * conflation as a `graph_entity` write of `commit` satisfying an `item` read of `commit`. Where a
 * metadata-key read has no type predicate anywhere in its enclosing literal (a JS-side
 * `meta["key"]` read is the common case — it isn't inside a SQL literal at all), the read is scoped
 * `"__ANY__"`: matched against the union of every key any writer emits under any type, which is
 * strictly weaker, and every such read is counted in `ambiguousReadCount` so that weaker confidence
 * stays visible in the artifact rather than blending into the strict-scope numbers.
 *
 * **Per-type scoping alone is not enough — matching is per-type AND per-service.** A read shaped
 * `WHERE service IN (…) AND type = 'ci_run' AND json_extract(metadata, '$.branch') = ?` reaches
 * every service in that IN-list at runtime, a set this census cannot resolve statically (the
 * placeholders are parameters). What it CAN do is fail closed: a metadata-key triple is matched
 * only when EVERY distinct service that writes the scoped type also emits that key — one covering
 * writer is not coverage, it is a partial match, and a partial match is exactly the shape of the
 * `github_actions` DORA-conclusion bug and the `preflight.ts`/`branch` bug this gate exists to
 * catch (of four `ci_run` writers, only `circleci` emits `branch`; a per-type-only check that
 * "some writer emits it" would have hidden that). A read whose scope type has writers but not
 * ALL of them emit the key is recorded with `matchState: "partial"` and the list of services that
 * DO emit it — visibly weaker than a bare `"unmatched"` (a key genuinely emitted nowhere under the
 * scope type), and the caller (Task 1.7's coverage map keys its per-service entries off exactly
 * this list) needs to be able to tell the two apart. A `type IN (...)` read scopes to more than one
 * type; it is only matched when EVERY writer of EVERY scoped type emits the key — anything short of
 * that is a partial match against the union of every emitting service found across all scoped types.
 */

import type { ReadTriple } from "./read-sites.ts";
import { type LiteralSpan, lineInSpan } from "./statement-literals.ts";
import type { WriterEmission } from "./writer-emissions.ts";

/**
 * The type value(s) "read beside" a metadata-key triple: every `kind: "type"` triple, on the SAME
 * tracked table, whose line falls inside the SQL literal span containing the metadata-key triple's
 * own line. Empty when the triple's line falls inside no literal at all (a JS-side read) or inside
 * a literal that carries no type predicate for that table — both cases are the `"__ANY__"` scope.
 *
 * A `type IN (...)` predicate legitimately contributes MULTIPLE values here — those are still "the
 * type(s) read beside" the metadata key, not an ambiguity to fall back from. Ambiguity is reserved
 * for the case this function reports as an empty set: no type predicate in scope at all.
 */
export function scopeTypesFor(
  triple: ReadTriple,
  spans: readonly LiteralSpan[],
  fileTypeTriples: readonly ReadTriple[],
): ReadonlySet<string> {
  const span = spans.find((s) => lineInSpan(s, triple.line));
  if (span === undefined) return new Set();
  const types = new Set<string>();
  for (const t of fileTypeTriples) {
    if (t.table !== triple.table) continue;
    if (lineInSpan(span, t.line)) types.add(t.value);
  }
  return types;
}

/**
 * The writer corpus, indexed for strict per-type-AND-per-service matching plus the weaker
 * `"__ANY__"` union check. `servicesByType` is every DISTINCT service (not row) that writes a
 * given type — a service with two emission rows for the same type counts once, since "does this
 * writer/connector emit the key" is the question, not "does this call site". `emittingServicesByType`
 * is, per type, the subset of those services with at least one emission row that includes the key.
 */
export type WriterIndex = {
  readonly writtenTypes: ReadonlySet<string>;
  readonly servicesByType: ReadonlyMap<string, ReadonlySet<string>>;
  readonly emittingServicesByType: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
  readonly allKeys: ReadonlySet<string>;
};

export function buildWriterIndex(writes: readonly WriterEmission[]): WriterIndex {
  const writtenTypes = new Set<string>();
  const servicesByType = new Map<string, Set<string>>();
  const emittingServicesByType = new Map<string, Map<string, Set<string>>>();
  const allKeys = new Set<string>();

  for (const w of writes) {
    writtenTypes.add(w.itemType);

    const services = servicesByType.get(w.itemType) ?? new Set<string>();
    services.add(w.service);
    servicesByType.set(w.itemType, services);

    const keyMap = emittingServicesByType.get(w.itemType) ?? new Map<string, Set<string>>();
    for (const key of w.metadataKeys) {
      allKeys.add(key);
      const emitters = keyMap.get(key) ?? new Set<string>();
      emitters.add(w.service);
      keyMap.set(key, emitters);
    }
    emittingServicesByType.set(w.itemType, keyMap);
  }

  return { writtenTypes, servicesByType, emittingServicesByType, allKeys };
}

/** Per-scope-type coverage of `key`: every distinct service that writes `type`, and the subset that emits `key`. */
type TypeCoverage = {
  readonly writingServices: ReadonlySet<string>;
  readonly emittingServices: ReadonlySet<string>;
};

/**
 * `services` (non-null only for an annotation carrying `service=…`, R4) narrows both sets to the
 * listed services. A scoped type none of the listed services writes is left with zero writers and
 * therefore never fully covered — fail closed rather than vacuously matched.
 */
function coverageForType(
  idx: WriterIndex,
  type: string,
  key: string,
  services: ReadonlySet<string> | null,
): TypeCoverage {
  const writing = idx.servicesByType.get(type) ?? new Set<string>();
  const emitting = idx.emittingServicesByType.get(type)?.get(key) ?? new Set<string>();
  if (services === null) return { writingServices: writing, emittingServices: emitting };
  return {
    writingServices: new Set([...writing].filter((s) => services.has(s))),
    emittingServices: new Set([...emitting].filter((s) => services.has(s))),
  };
}

/**
 * Matches a metadata-key triple against every type in `scopeTypes` (non-empty — the `"__ANY__"`
 * case is handled by the caller before this is reached): fully matched only when EVERY distinct
 * service writing EVERY scoped type also emits the key. Anything short of that returns the union
 * of emitting services found across all scoped types — empty when the key is emitted nowhere in
 * scope (`matchState` becomes `"unmatched"` at the call site), non-empty when at least one writer
 * covers it but not all do (`"partial"`).
 */
export function matchMetadataKeyAcrossTypes(
  idx: WriterIndex,
  scopeTypes: ReadonlySet<string>,
  key: string,
  services: ReadonlySet<string> | null,
): { readonly matched: boolean; readonly emittingServices: readonly string[] } {
  const emitting = new Set<string>();
  let fullyCovered = true;
  for (const type of scopeTypes) {
    const { writingServices, emittingServices } = coverageForType(idx, type, key, services);
    for (const s of emittingServices) emitting.add(s);
    if (writingServices.size === 0 || emittingServices.size < writingServices.size) {
      fullyCovered = false;
    }
  }
  return { matched: fullyCovered, emittingServices: [...emitting].sort() };
}
