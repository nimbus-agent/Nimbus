/** Finds the metadata keys JavaScript reads from a row, outside any SQL literal. */

import { stripComments } from "../../lib.ts";
import { type JsReadSink, metaOrigin } from "./meta-origin.ts";
import { findMatchingDelimiter, lineAtIndex } from "./source-scan.ts";
import type { NonItemRead, ReadTriple } from "./types.ts";

/**
 * `meta[...]` / `metadata[...]`, with or without the `?.` optional-chaining operator, keyed by a
 * single- or double-quoted literal — the JS-side counterpart to `metadataKeyRegex` above.
 * `metrics/dora.ts:110` reads `if (meta?.["conclusion"] !== "success") continue;`: optional
 * chaining, which a plain `meta\[` pattern does not match. `conclusion` is one of the keys the
 * DORA bug turns on, so a regex without the `(?:\?\.)?` alternation would miss the read on the
 * very lane this gate was built for. Built fresh per call, never module-level — Task 1.2's hazard
 * (a shared `g`-flagged RegExp across nested/recursive scans hangs `bun test` rather than failing).
 *
 * Groups: 1 = a leading `.` when the receiver is dotted (`row.metadata[...]`), 2 = the receiver
 * identifier (`meta` or `metadata`), 3 = the key. `metaOrigin` reads 1 and 2.
 */
function jsMetadataReadRegex(): RegExp {
  return /(\.)?\b(meta(?:data)?)(?:\?\.)?\[\s*['"]([A-Za-z0-9_]+)['"]\s*\]/g;
}

/** Matches a `function <name>(` declaration head, exported or not. Built fresh per call, same reason. */
function functionHeadRegex(): RegExp {
  return /\bfunction\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
}

/**
 * Cross-file manifest of helper functions that read a metadata key on the caller's behalf.
 * `dora.ts:60`'s `repoLikeMatchesUrn` is how `repo` hides from a per-call-site window — a
 * same-file helper the census would otherwise never see the key of; `metrics/service-identity
 * .ts:68`'s `repoMetadataMatchesUrn` is a second binder with the same shape, found during
 * feasibility and not yet verified end to end. The manifest exists precisely so the extractor
 * never has to resolve which call site reaches which helper (that is a call graph, out of scope
 * here) — it scans the DEFINITION wherever one appears and attributes the keys there.
 *
 * **Currently subsumed, stated rather than left implicit:** `collectJsMetadataReads`'s whole-file
 * pass already scans every byte of a file, including a listed helper's own body, so today this
 * manifest does no work a plain whole-file scan would not already do on its own — the two named
 * helpers' bodies use the literal `metadata["key"]` shape the whole-file regex already matches.
 * It is retained, not because it is load-bearing yet, but because it becomes load-bearing the
 * moment the direct pass narrows to a bounded per-call-site window (the shape the design spec
 * describes, §4.2.2) instead of the whole file — at that point a same-file helper's keys stop
 * being visible except through this manifest. Until then, this is a defensive/forward-declared
 * mechanism, not an active one.
 */
export const METADATA_READER_HELPERS: readonly string[] = [
  "repoLikeMatchesUrn",
  "repoMetadataMatchesUrn",
];

/**
 * Adds one `item`/`metadata-key` triple for every JS-side metadata read found anywhere in
 * comment-stripped `contents` — only `item` rows carry a JSON `metadata` column read this way in
 * v1 — plus every key read inside the body of a same-named function declaration listed in
 * `METADATA_READER_HELPERS`. A helper's own body is already part of `contents`, so the two passes
 * necessarily overlap; `addUniqueTriple` is what keeps that overlap from surfacing as duplicate
 * rows while still making the manifest's promise ("a helper contributes its keys at its definition
 * site") true by construction, not by accident of the whole-file pass's reach.
 *
 * **The blanket `item` attribution is a measured bound, not a structural guarantee.** `graph_entity`
 * and `graph_relation` both carry their own `metadata TEXT` column (`index/graph-v7-sql.ts:8,23`),
 * so a file that parses ONE of those rows' metadata the same way (`meta["key"]`/`metadata["key"]`,
 * with or without `?.`) would be misattributed to `item` here — the exact cross-table conflation
 * this whole gate exists to prevent, arriving through the JS door instead of the SQL one the rest
 * of this file guards against with `resolveTable`. Measured against every non-test file under
 * `packages/gateway/src`, not assumed: zero of them contain a JS metadata read that touches only
 * graph tables — every real match found (`negotiate.ts`, `graph-populator.ts`) reads `item.metadata`
 * (or an `IndexedItemGraphInput`'s `row.metadata`, itself an item field) even in files that are
 * otherwise all about `graph_entity`/`graph_relation`. This breaks the day someone parses a
 * `graph_entity.metadata` or `graph_relation.metadata` value with this same JS shape in a non-test
 * file — re-measure before trusting `item` attribution again if that ever happens, rather than
 * assuming this comment is still true.
 */
export function collectJsMetadataReads(
  contents: string,
  file: string,
  out: ReadTriple[],
  nonItem: NonItemRead[],
): void {
  const stripped = stripComments(contents);
  const sink: JsReadSink = { file, out, nonItem, braces: undefined };

  scanJsMetadataReads(stripped, stripped, 0, sink);

  for (const helper of findHelperBodies(stripped)) {
    scanJsMetadataReads(stripped, helper.body, helper.start, sink);
  }
}

/** A named helper's body text plus the absolute index (into the comment-stripped file) it starts at. */
type HelperBody = { readonly body: string; readonly start: number };

/**
 * Locates every `function <name>(...) { ... }` declaration in `src` whose name is listed in
 * `METADATA_READER_HELPERS` and returns its body text plus where that body starts. Finding the
 * call site that *reaches* a helper is explicitly out of scope — that is a call graph — this only
 * has to find the DEFINITION, wherever it appears in the file.
 */
function findHelperBodies(src: string): readonly HelperBody[] {
  const out: HelperBody[] = [];
  const re = functionHeadRegex();
  let m: RegExpExecArray | null = re.exec(src);
  while (m !== null) {
    const name = m[1];
    if (name !== undefined && METADATA_READER_HELPERS.includes(name)) {
      const parenOpen = m.index + m[0].length - 1;
      const parenClose = findMatchingDelimiter(src, parenOpen, "(", ")");
      const braceOpen = parenClose === -1 ? -1 : src.indexOf("{", parenClose);
      const braceClose = braceOpen === -1 ? -1 : findMatchingDelimiter(src, braceOpen, "{", "}");
      if (braceOpen !== -1 && braceClose !== -1) {
        out.push({ body: src.slice(braceOpen + 1, braceClose), start: braceOpen + 1 });
      }
    }
    m = re.exec(src);
  }
  return out;
}

/**
 * Scans `text` (a slice of `fullStripped` starting at `baseIndex`) for JS-side metadata reads and
 * classifies each one before recording it, with a line number recovered from its absolute position
 * in `fullStripped`:
 * - an assignment TARGET (`meta["k"] = v`) is a write a builder performs, not a read — skipped;
 * - otherwise `metaOrigin` decides: `"item"` → an `item`/`metadata-key` triple in `sink.out`,
 *   `"not-item"` → a `NonItemRead` in `sink.nonItem` (visible, never gated).
 * One scanner feeds both `extractReadTriples` and `extractNonItemJsReads`, so the two can never
 * disagree about which matches exist.
 */
function scanJsMetadataReads(
  fullStripped: string,
  text: string,
  baseIndex: number,
  sink: JsReadSink,
): void {
  const re = jsMetadataReadRegex();
  let m: RegExpExecArray | null = re.exec(text);
  while (m !== null) {
    const dotted = m[1] === ".";
    const receiver = m[2];
    const value = m[3];
    if (
      receiver !== undefined &&
      value !== undefined &&
      !isAssignmentTarget(text, m.index + m[0].length)
    ) {
      const receiverIndex = baseIndex + m.index + (dotted ? 1 : 0);
      const line = lineAtIndex(fullStripped, receiverIndex);
      const { file } = sink;
      if (metaOrigin(fullStripped, receiverIndex, receiver, dotted, sink) === "item") {
        addUniqueTriple(sink.out, { table: "item", kind: "metadata-key", value, file, line });
      } else if (!sink.nonItem.some((r) => r.line === line && r.value === value)) {
        sink.nonItem.push({ file, line, value });
      }
    }
    m = re.exec(text);
  }
}

/**
 * `X["k"]` followed by a plain `=` (not `==`, `===`, `=>`) is an assignment TARGET — a write. The
 * 40-char window tolerates aligned whitespace / a line break before `=`.
 */
function isAssignmentTarget(text: string, endIndex: number): boolean {
  return /^\s*=(?![=>])/.test(text.slice(endIndex, Math.min(text.length, endIndex + 40)));
}

/**
 * Pushes `candidate` only if an identical triple is not already present. The whole-file JS pass
 * and the named-helper-body pass necessarily overlap (a helper's body is part of the whole file),
 * and this is what keeps that overlap from surfacing as duplicate rows.
 */
function addUniqueTriple(out: ReadTriple[], candidate: ReadTriple): void {
  const exists = out.some(
    (t) =>
      t.table === candidate.table &&
      t.kind === candidate.kind &&
      t.value === candidate.value &&
      t.file === candidate.file &&
      t.line === candidate.line,
  );
  if (!exists) out.push(candidate);
}
