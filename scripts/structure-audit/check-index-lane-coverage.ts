#!/usr/bin/env bun

/**
 * Task 1.6 — census assembly for the index lane-coverage gate (spec B4).
 *
 * Assembles the already-committed Tasks 1.1–1.5 into one census over `packages/gateway/src/**`:
 * every production read predicate on `item.type` / `item.metadata.<key>` (plus the same shape on
 * `graph_entity`/`graph_relation`, carried for visibility only), every production write, and the
 * diff between them — which `item` reads no writer in the scoped corpus satisfies.
 *
 * `collectLaneCensus` is pure (no I/O, no filesystem access) — only `run()` below touches disk.
 *
 * Without `--check` it is a report: it writes `docs/structure-audit/index-lane-census.json` and
 * always exits 0, like `collectDbRunCensus` in `check-nimbus-invariants.ts`. With `--check` it is
 * a READ-ONLY gate: it computes the same census but writes nothing (so a preflight or CI run never
 * dirties the committed artifact), then runs `lane-census/gate.ts` `evaluateLaneGate` over
 * `LANE_EXEMPTIONS` and exits 1 on any violation.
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

import type { FileEntry } from "./check-nimbus-invariants.ts";
import {
  type AnnotationError,
  extractAnnotations,
  type LaneAnnotation,
} from "./lane-census/annotations.ts";
import { contractEmissions } from "./lane-census/contract-emissions.ts";
import { LANE_EXEMPTIONS } from "./lane-census/exemptions.ts";
import { evaluateLaneGate } from "./lane-census/gate.ts";
import {
  extractNonItemJsReads,
  extractReadTriples,
  type NonItemRead,
  type ReadTriple,
} from "./lane-census/read-sites.ts";
import { extractSqlLiterals, type SqlLiteral } from "./lane-census/sql-literals.ts";
import {
  extractWriterEmissions,
  WRITER_EXCLUDE,
  WRITER_INCLUDE,
  type WriterEmission,
} from "./lane-census/writer-emissions.ts";
import { auditOutputPath, iterateSourceFiles } from "./lib.ts";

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

/** `[qualifier.]type = ?` — the parameterized counterpart to `read-sites.ts`'s literal-value regex. Built fresh per call, matching this directory's convention (a shared `g`-flagged RegExp across calls is Task 1.2's hazard). */
function parameterizedTypeRegex(): RegExp {
  return /(?:\b[a-z_][a-z0-9_]*\.)?\btype\s*=\s*\?/gi;
}

/** 1-indexed line of `indexInSql` within `literal`, same counting rule every file in this directory uses. */
function lineWithinLiteral(literal: SqlLiteral, indexInSql: number): number {
  let offset = 0;
  for (let i = 0; i < indexInSql; i++) {
    if (literal.sql[i] === "\n") offset++;
  }
  return literal.line + offset;
}

/** Every `type = ?` site in `contents`, by line — one pass over the file's SQL literals. */
function findParameterizedTypeReads(contents: string): readonly { readonly line: number }[] {
  const out: { line: number }[] = [];
  for (const literal of extractSqlLiterals(contents)) {
    const re = parameterizedTypeRegex();
    let m: RegExpExecArray | null = re.exec(literal.sql);
    while (m !== null) {
      out.push({ line: lineWithinLiteral(literal, m.index) });
      m = re.exec(literal.sql);
    }
  }
  return out;
}

/** The line span (1-indexed, inclusive) a SQL literal occupies, derived from its own newline count. */
type LiteralSpan = { readonly startLine: number; readonly endLine: number };

function computeLiteralSpans(contents: string): readonly LiteralSpan[] {
  return extractSqlLiterals(contents).map((literal) => {
    let newlines = 0;
    for (const ch of literal.sql) {
      if (ch === "\n") newlines++;
    }
    return { startLine: literal.line, endLine: literal.line + newlines };
  });
}

/** Whether `line` falls inside `span`. */
function lineInSpan(span: LiteralSpan, line: number): boolean {
  return line >= span.startLine && line <= span.endLine;
}

/**
 * Spec §5.1: test helpers, which `iterateSourceFiles` yields (it excludes only `*.test.ts`), hold no
 * production read or write; a fixture row counted as a write would satisfy a read no connector does.
 */
export function isProductionFile(relPath: string): boolean {
  return !/(?:^|[/.-])test-helpers?(?:[/.]|$)/.test(relPath);
}

/**
 * Whether `relPath` is a real production write site under Task 1.5's `WRITER_INCLUDE`/
 * `WRITER_EXCLUDE` corpus rules — the one place this file decides which files are scanned as
 * writers, mirroring the same prefix/substring rules the constants document.
 */
function isWriterFile(relPath: string): boolean {
  const included = WRITER_INCLUDE.some(
    (prefix) => relPath === prefix || relPath.startsWith(prefix),
  );
  if (!included || !isProductionFile(relPath)) return false;
  return !WRITER_EXCLUDE.some((marker) => relPath.includes(marker));
}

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
function scopeTypesFor(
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
type WriterIndex = {
  readonly writtenTypes: ReadonlySet<string>;
  readonly servicesByType: ReadonlyMap<string, ReadonlySet<string>>;
  readonly emittingServicesByType: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
  readonly allKeys: ReadonlySet<string>;
};

function buildWriterIndex(writes: readonly WriterEmission[]): WriterIndex {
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
function matchMetadataKeyAcrossTypes(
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

  const unmatchedItemReads: UnmatchedReadTriple[] = [];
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

/**
 * Corpus-level checks on one annotation (R4): every scoped type must have a writer, and every
 * listed service must write at least one of the scoped types — otherwise the annotation narrows
 * the read to a writer set that cannot exist, which would make its verdict meaningless.
 */
function validateAnnotation(a: LaneAnnotation, idx: WriterIndex): readonly AnnotationError[] {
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
function resolveReadScope(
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
function narrowestCovering(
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

// -------------------------------------------------------------------------------------------
// CLI entry point — the only part of this file that touches the filesystem.
// -------------------------------------------------------------------------------------------

/**
 * `imap`/`protonmail` write item rows through a generic cross-file mapper whose call sites are
 * plain function calls rather than an inline `{ service: ..., type: ..., metadata: ... }` object
 * literal, so their real writes produce ZERO `WriterEmission` rows in this corpus. If this
 * artifact reports `imap:email` or `protonmail:email` (or any other imap/protonmail lane) as
 * unmatched, that is this corpus blind spot surfacing, not a confirmed dead lane — read it that
 * way, don't silently trust the diff. `__UNRESOLVED__` writer rows carry no such risk: they can
 * never accidentally *match* a read (no real read predicate has the literal value
 * `"__UNRESOLVED__"`), so an unresolved writer can only ever cost a missed dead-lane detection,
 * never a false "covered".
 */
const KNOWN_BLIND_SPOTS: readonly string[] = [
  "imap and protonmail write item rows through a generic cross-file mapper called with plain " +
    "function-call arguments rather than an inline `{ service, type, metadata }` object literal, " +
    "so their real writes produce zero WriterEmission rows here. An `imap:*`/`protonmail:*` entry " +
    "in unmatchedItemReads is this blind spot, not a confirmed dead lane.",
  "Reads are collected only as SQL `json_extract` paths and bracket-indexed JS reads spelled " +
    '`meta["k"]` / `metadata["k"]`. Accessor-helper reads (`stringField(meta, "k")`, ' +
    "`finiteNumberField`, `nonEmptyStringField`, `stringArrayField`, …), dotted reads (`meta.k`) " +
    'and reads on another receiver name (e.g. `stringField(row.metadata, "merge_commit_sha")`) ' +
    "are not in `reads` at all, so a dead key read that way is invisible to this census.",
  "Annotation spans are computed over comment- and string-stripped code, but regex literals are " +
    "not stripped: a regex literal containing `//` or an unbalanced `(` inside an annotated " +
    "statement can end or extend that annotation's span at the wrong place.",
];

/**
 * Reconciles a raw `packages/gateway/src/**\/*.ts` (minus `*.test.ts`) SQL-literal count of 483
 * against this artifact's file set, which is `iterateSourceFiles()` scoped to `packages/gateway/src/`
 * and additionally excludes `*-sql.ts` files (`lib.ts`'s `iterateGlob`, a repo-wide convention every
 * other structure-audit script already relies on, not something this file introduced). The
 * difference — 4 literals in exactly 4 `*-sql.ts` files (`index/entity-metadata-v54-sql.ts`,
 * `index/fleet-subjects-v63-sql.ts`, `index/glossary-manual-v46-sql.ts`,
 * `index/unified-item-v3-sql.ts`) — is fully explained and has ZERO effect on this artifact's
 * `reads`/`writes`/`unmatchedItemReads`: three are pure schema DDL (`CREATE TABLE`/`VIEW`/`TRIGGER`)
 * whose only SQL-shaped literal is an internal FTS-sync `SELECT` inside a trigger body, never a
 * production read predicate; the fourth, `entity-metadata-v54-sql.ts`, is a one-time migration
 * `UPDATE graph_entity SET ... WHERE type IN (...)` — a real `type IN (...)` predicate, but scoped
 * to `graph_entity`, which this artifact already excludes from `unmatchedItemReads` by table (see
 * the module doc comment), and it is historical migration SQL, not a live read site, which is
 * precisely what `-sql.ts` exclusion exists to filter out repo-wide.
 */
const SQL_LITERAL_SCOPE_NOTE =
  "A raw scan of packages/gateway/src/**/*.ts (minus *.test.ts) with extractSqlLiterals finds " +
  "483 SQL-shaped literals. This artifact's file set additionally excludes *-sql.ts files (an " +
  "existing, repo-wide iterateSourceFiles() convention, not specific to this gate), which drops " +
  "exactly 4 literals in 4 files: index/entity-metadata-v54-sql.ts, index/fleet-subjects-v63-sql.ts, " +
  "index/glossary-manual-v46-sql.ts, index/unified-item-v3-sql.ts. Three are schema DDL (their only " +
  "SQL-shaped text is an internal FTS-sync SELECT inside a CREATE TRIGGER body); the fourth is a " +
  "one-time graph_entity migration UPDATE, already out of scope by table. None is a live read " +
  "predicate reachable at runtime, so this fully explains the 483-vs-479 gap with zero effect on " +
  "reads/writes/unmatchedItemReads below.";

async function run(): Promise<void> {
  const files: FileEntry[] = [];
  for await (const f of iterateSourceFiles()) {
    if (!f.relPath.startsWith("packages/gateway/src/")) continue;
    files.push({ relPath: f.relPath, contents: f.contents });
  }

  const census = collectLaneCensus(files, { contractEmissions: contractEmissions() });

  const totalUnmatched = census.unmatchedItemReads.filter(
    (r) => r.matchState === "unmatched",
  ).length;
  const totalPartial = census.unmatchedItemReads.filter((r) => r.matchState === "partial").length;

  const outPath = auditOutputPath("index-lane-census.json");
  // No `generatedAt` (or any other run-varying field): every sibling artifact in
  // docs/structure-audit/ is content-stable across repeated runs on an unchanged tree, and git
  // already records who/when a real change landed. A timestamp here would make `audit:lane-census`
  // dirty the working tree on every invocation — the exact kind of artifact noise that trains a
  // reviewer to skim diffs, which is precisely when a real census change goes unnoticed.
  const artifact = {
    knownBlindSpots: KNOWN_BLIND_SPOTS,
    sqlLiteralScopeNote: SQL_LITERAL_SCOPE_NOTE,
    counts: {
      reads: census.reads.length,
      writes: census.writes.length,
      unmatchedItemReads: census.unmatchedItemReads.length,
      // Breakdown of the row above by matchState — total absence vs. some-but-not-all-writers.
      totalAbsence: totalUnmatched,
      partialCoverage: totalPartial,
      ambiguousReadCount: census.ambiguousReadCount,
      parameterizedReads: census.parameterizedReads.length,
      nonItemReads: census.nonItemReads.length,
      unscopedReads: census.unscopedReads.length,
      annotationErrors: census.annotationErrors.length,
    },
    reads: census.reads,
    writes: census.writes,
    unmatchedItemReads: census.unmatchedItemReads,
    ambiguousReadCount: census.ambiguousReadCount,
    parameterizedReads: census.parameterizedReads,
    nonItemReads: census.nonItemReads,
    unscopedReads: census.unscopedReads,
    annotationErrors: census.annotationErrors,
  };
  // `--check` is read-only: a preflight or CI gate run must never dirty the committed artifact.
  const check = process.argv.includes("--check");
  if (!check) await Bun.write(outPath, `${JSON.stringify(artifact, null, 2)}\n`);

  console.log(
    `index-lane census: ${census.reads.length} reads, ${census.writes.length} writes, ` +
      `${census.unmatchedItemReads.length} unmatched item reads ` +
      `(${totalUnmatched} total absence, ${totalPartial} partial coverage), ` +
      `${census.ambiguousReadCount} ambiguous (__ANY__-scoped), ` +
      `${census.parameterizedReads.length} parameterized, ` +
      `${census.nonItemReads.length} non-item JS reads (not gated), ` +
      `${census.unscopedReads.length} unscoped, ${census.annotationErrors.length} annotation errors` +
      (check ? " (--check: artifact not written)" : ` → ${outPath}`),
  );
  if (!check) return;
  const violations = evaluateLaneGate(census, LANE_EXEMPTIONS);
  for (const v of violations) console.log(`${v.file}:${v.line} [${v.kind}] ${v.message}`);
  if (violations.length > 0) {
    console.log(`index-lane census gate: ${violations.length} violation(s)`);
    process.exit(1);
  }
  console.log(`index-lane census gate: ok (${LANE_EXEMPTIONS.length} exemptions)`);
}

if (import.meta.main) await run();
