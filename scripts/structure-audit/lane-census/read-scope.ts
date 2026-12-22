/** Applies `lane-census:` annotations to a read: which types and services scope it. */

import type { AnnotationError, LaneAnnotation } from "./annotations.ts";
import type { WriterIndex } from "./writer-coverage.ts";

/**
 * Corpus-level checks on one annotation (R4): every scoped type must have a writer, and every
 * listed service must write at least one of the scoped types — otherwise the annotation narrows
 * the read to a writer set that cannot exist, which would make its verdict meaningless.
 */
export function validateAnnotation(
  a: LaneAnnotation,
  idx: WriterIndex,
): readonly AnnotationError[] {
  const out: AnnotationError[] = [];
  for (const t of a.types) {
    if (!idx.writtenTypes.has(t)) {
      out.push({
        file: a.file,
        line: a.line,
        message: `annotation names type '${t}', which no writer emits`,
      });
    }
  }
  if (a.services === null) return out;
  for (const s of a.services) {
    if (!a.types.some((t) => idx.servicesByType.get(t)?.has(s) === true)) {
      out.push({
        file: a.file,
        line: a.line,
        message: `annotation lists service '${s}', which writes none of ${a.types.join(", ")}`,
      });
    }
  }
  // A scoped type the listed services do not write is left with no writer at all, so a read it
  // scopes could never be matched. (A type no writer emits is already reported above.)
  for (const t of a.types) {
    if (!idx.writtenTypes.has(t)) continue;
    const writers = idx.servicesByType.get(t);
    if (!a.services.some((s) => writers?.has(s) === true)) {
      out.push({
        file: a.file,
        line: a.line,
        message: `annotation scopes type '${t}', which none of ${a.services.join(", ")} writes`,
      });
    }
  }
  return out;
}

/**
 * The type and service scope one metadata-key read is matched under (R4, amended by the final
 * review's I-1 ruling).
 *
 * - No covering annotation: the SQL-derived scope, no service narrowing.
 * - Annotation, SQL scope EMPTY (a JS `meta["k"]` read, or SQL scoped only by `type = ?`): the
 *   annotation supplies the types, and `service=` narrows them.
 * - Annotation, SQL scope NON-EMPTY and fully covered by the annotation's types: the SQL types stay
 *   authoritative and `service=` still narrows them.
 * - Annotation, SQL scope NON-EMPTY and NOT fully covered: the annotation contradicts the
 *   statement. The read is matched against its OWN SQL types with no narrowing, and `contradiction`
 *   names those types so the caller can report it — an annotation sized for one query must never
 *   lend its type to a differently-typed query that happens to sit inside its span.
 */
export function resolveReadScope(
  annotation: LaneAnnotation | undefined,
  sqlTypes: ReadonlySet<string>,
): {
  readonly scopeTypes: ReadonlySet<string>;
  readonly services: ReadonlySet<string> | null;
  readonly contradiction: string | null;
} {
  if (annotation === undefined)
    return { scopeTypes: sqlTypes, services: null, contradiction: null };
  const services = annotation.services === null ? null : new Set(annotation.services);
  if (sqlTypes.size === 0) {
    return { scopeTypes: new Set(annotation.types), services, contradiction: null };
  }
  if ([...sqlTypes].every((t) => annotation.types.includes(t))) {
    return { scopeTypes: sqlTypes, services, contradiction: null };
  }
  return { scopeTypes: sqlTypes, services: null, contradiction: [...sqlTypes].sort().join(", ") };
}

/**
 * The NARROWEST annotation whose span contains `line` — an inner statement annotation inside an
 * annotated function wins over the function's, so the inner one is never falsely reported stale.
 */
export function narrowestCovering(
  annotations: readonly LaneAnnotation[],
  line: number,
): LaneAnnotation | undefined {
  let best: LaneAnnotation | undefined;
  for (const a of annotations) {
    if (line < a.startLine || line > a.endLine) continue;
    if (best === undefined || a.endLine - a.startLine < best.endLine - best.startLine) best = a;
  }
  return best;
}
