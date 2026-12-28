/** Assembles the census: every read predicate, every write, and the reads no writer satisfies. Pure. */

import type { FileEntry } from "../check-nimbus-invariants.ts";
import { type AnnotationError, extractAnnotations, type LaneAnnotation } from "./annotations.ts";
import { isProductionFile, isWriterFile } from "./census-files.ts";
import { narrowestCovering, resolveReadScope, validateAnnotation } from "./read-scope.ts";
import {
  extractNonItemJsReads,
  extractReadTriples,
  type NonItemRead,
  type ReadTriple,
} from "./read-sites.ts";
import {
  computeLiteralSpans,
  findParameterizedTypeReads,
  type LiteralSpan,
} from "./statement-literals.ts";
import { collectTypeListReads } from "./type-lists.ts";
import { buildWriterIndex, matchMetadataKeyAcrossTypes, scopeTypesFor } from "./writer-coverage.ts";
import { extractWriterEmissions, type WriterEmission } from "./writer-emissions.ts";

export type ParameterizedRead = { readonly file: string; readonly line: number };

export type MatchState = "unmatched" | "partial";

/**
 * A `ReadTriple` (Task 1.3/1.4's committed interface, unmodified) plus this file's verdict on it.
 * `matchState: "unmatched"` — for `kind: "type"`, no writer emits the type at all; for
 * `kind: "metadata-key"`, no writer of the scoped type(s) emits the key either (total absence).
 * `matchState: "partial"` — `kind: "metadata-key"` only: at least one writer of a scoped type
 * emits the key, but at least one other writer of a scoped type does not — `partialCoverage` lists
 * the distinct services that DO. A partial match is still an unmatched read: the gate this feeds
 * treats "one writer covers it" as a defect, not coverage.
 */
export type UnmatchedReadTriple = ReadTriple & {
  readonly matchState: MatchState;
  readonly partialCoverage?: readonly string[];
};

export type LaneCensus = {
  readonly reads: readonly ReadTriple[];
  readonly writes: readonly WriterEmission[];
  /** `item` reads (only — `graph_entity`/`graph_relation` are never gated in v1) no writer fully satisfies. */
  readonly unmatchedItemReads: readonly UnmatchedReadTriple[];
  /**
   * Count of `item` metadata-key reads that carried no type predicate anywhere in their enclosing
   * SQL literal (or, for a JS-side `meta["key"]` read, no enclosing SQL literal at all) — the
   * `"__ANY__"` scope. These are still checked (against the weaker union-of-everything pool) and
   * may still land in `unmatchedItemReads`; this count is what makes the weaker confidence of that
   * subset visible rather than indistinguishable from a strictly type-scoped result.
   */
  readonly ambiguousReadCount: number;
  /** Every `type = ?` (or `qualifier.type = ?`) site, by file and line — never gated, always visible. */
  readonly parameterizedReads: readonly ParameterizedRead[];
  /**
   * JS-side `meta["k"]` reads in production files whose receiver R5 decided is NOT an `item` row's
   * metadata (a vendor/config object). Dropped from `reads` and never gated — kept here so a wrong
   * not-item verdict stays visible in the artifact instead of vanishing.
   */
  readonly nonItemReads: readonly NonItemRead[];
  /**
   * `item` metadata-key reads with no SQL type scope AND no covering `// lane-census: scope=…`
   * annotation (spec §5.3). Still counted in `ambiguousReadCount` and matched against the weaker
   * `"__ANY__"` pool for the report; listed here because the gate needs each one scoped.
   */
  readonly unscopedReads: readonly ReadTriple[];
  /**
   * Every annotation defect: the file-local ones `extractAnnotations` finds (malformed, doubled,
   * covers nothing, above a compound statement) plus the corpus-level ones found here — a scoped
   * type no writer emits, a listed service that writes none of the scoped types, and an annotation
   * that scoped no metadata read at all (stale).
   */
  readonly annotationErrors: readonly AnnotationError[];
};

/**
 * Type-scope sentinel for a metadata-key read with no type predicate in its enclosing literal.
 * Documents the value `scopeTypesFor` returns as an empty set (see its doc comment) — never
 * assigned anywhere, since an empty `ReadonlySet<string>` already carries this meaning, but the
 * artifact's own vocabulary (LaneCensus doc comment, `check-index-lane-coverage.test.ts`) names it
 * literally, so it is exported rather than left implicit in prose alone.
 */
export const ANY_SCOPE = "__ANY__";

/**
 * Assembles the full lane census over `files`: every read triple, every writer emission (scoped by
 * `WRITER_INCLUDE`/`WRITER_EXCLUDE`), the `item`-table reads no writer satisfies, the count of
 * type-unscoped (`"__ANY__"`) metadata-key reads, and every parameterized `type = ?` site.
 *
 * Pure — takes file contents already in memory, does no filesystem access itself.
 */
export type CensusOptions = { readonly contractEmissions?: readonly WriterEmission[] };

export function collectLaneCensus(
  files: readonly FileEntry[],
  opts: CensusOptions = {},
): LaneCensus {
  const reads: ReadTriple[] = [];
  const writes: WriterEmission[] = [];
  const parameterizedReads: ParameterizedRead[] = [];
  const nonItemReads: NonItemRead[] = [];

  const annotationErrors: AnnotationError[] = [];

  type PerFile = {
    readonly fileReads: readonly ReadTriple[];
    readonly spans: readonly LiteralSpan[];
    readonly annotations: readonly LaneAnnotation[];
  };
  const perFile: PerFile[] = [];

  for (const f of files) {
    if (isProductionFile(f.relPath)) {
      const fileReads = extractReadTriples(f.relPath, f.contents);
      reads.push(...fileReads);
      const { annotations, errors } = extractAnnotations(f.relPath, f.contents);
      annotationErrors.push(...errors);
      perFile.push({ fileReads, spans: computeLiteralSpans(f.contents), annotations });
      nonItemReads.push(...extractNonItemJsReads(f.relPath, f.contents));

      for (const p of findParameterizedTypeReads(f.contents)) {
        parameterizedReads.push({ file: f.relPath, line: p.line });
      }
    }

    if (isWriterFile(f.relPath)) {
      writes.push(...extractWriterEmissions(f.relPath, f.contents));
    }
  }

  writes.push(...(opts.contractEmissions ?? []));
  const writerIndex = buildWriterIndex(writes);

  // Apart from each file's own reads: a list gives the metadata reads around it no type scope.
  const listReads = collectTypeListReads(files, writerIndex.writtenTypes);
  reads.push(...listReads);

  const unmatchedItemReads: UnmatchedReadTriple[] = listReads
    .filter((read) => !writerIndex.writtenTypes.has(read.value))
    .map((read) => ({ ...read, matchState: "unmatched" }));
  const unscopedReads: ReadTriple[] = [];
  let ambiguousReadCount = 0;
  const usedAnnotations = new Set<LaneAnnotation>();
  const contradictionKeys = new Set<string>();

  for (const { annotations } of perFile) {
    for (const a of annotations) annotationErrors.push(...validateAnnotation(a, writerIndex));
  }

  for (const { fileReads, spans, annotations } of perFile) {
    const typeTriples = fileReads.filter((t) => t.kind === "type");

    for (const triple of fileReads) {
      // graph_entity / graph_relation are carried in `reads` for visibility but are never gated
      // in v1 — the writer corpus below is built exclusively from `item` writes, so a graph-table
      // triple could never be more than an accidental, meaningless match anyway.
      if (triple.table !== "item") continue;

      if (triple.kind === "type") {
        if (!writerIndex.writtenTypes.has(triple.value)) {
          unmatchedItemReads.push({ ...triple, matchState: "unmatched" });
        }
        continue;
      }

      // kind === "metadata-key". R4 (amended): a covering annotation SUPPLIES the type scope only
      // when the read's own SQL literal has none; a read the SQL already scopes keeps its SQL
      // types, and the annotation may only narrow it by service — never re-type it.
      const annotation = narrowestCovering(annotations, triple.line);
      if (annotation !== undefined) usedAnnotations.add(annotation);
      const { scopeTypes, services, contradiction } = resolveReadScope(
        annotation,
        scopeTypesFor(triple, spans, typeTriples),
      );
      if (contradiction !== null && annotation !== undefined) {
        const key = `${annotation.file}:${triple.line}:${contradiction}`;
        if (!contradictionKeys.has(key)) {
          contradictionKeys.add(key);
          annotationErrors.push({
            file: annotation.file,
            line: triple.line,
            message: `annotation contradicts the statement's SQL type scope (${contradiction})`,
          });
        }
      }
      if (scopeTypes.size === 0) {
        unscopedReads.push(triple);
        // "__ANY__" scope: unchanged from the per-type design — checked against the weaker
        // global union (any writer of any type emitting the key counts), never per-service,
        // since there is no type context here to check per-writer coverage against.
        ambiguousReadCount++;
        if (!writerIndex.allKeys.has(triple.value)) {
          unmatchedItemReads.push({ ...triple, matchState: "unmatched" });
        }
        continue;
      }

      const { matched, emittingServices } = matchMetadataKeyAcrossTypes(
        writerIndex,
        scopeTypes,
        triple.value,
        services,
      );
      if (!matched) {
        unmatchedItemReads.push(
          emittingServices.length > 0
            ? { ...triple, matchState: "partial", partialCoverage: emittingServices }
            : { ...triple, matchState: "unmatched" },
        );
      }
    }
  }

  for (const { annotations } of perFile) {
    for (const a of annotations) {
      if (!usedAnnotations.has(a)) {
        annotationErrors.push({
          file: a.file,
          line: a.line,
          message: "annotation covers no metadata read",
        });
      }
    }
  }

  return {
    reads,
    writes,
    unmatchedItemReads,
    ambiguousReadCount,
    parameterizedReads,
    nonItemReads,
    unscopedReads,
    annotationErrors,
  };
}
