/** Reads a leg's check annotations into the tests that failed once and passed on the retry. */

import { isRecord } from "../../structure-audit/_gh-audit.ts";

/** The `path` GitHub records for an annotation whose workflow command named no file. */
const NO_FILE = ".github";

const FLAKY_TITLE = "Flaky test";
const MASKED_TITLE = "Retry masked a failure";
const NOT_HELPED_TITLE = "Retry did not help";
const TEST_FAILED_TITLE = "Test failed";
/** The legacy loop's warning for an attempt 1 that failed without a `(fail)` line. */
const LEGACY_UNNAMED_TITLE = "Attempt 1 failed with no (fail) line";

// ── Annotations ───────────────────────────────────────────────────────────────────────────────

/** The fields of a GitHub check-run annotation this report reads. */
export interface Annotation {
  readonly path: string;
  /** `undefined` when the workflow command named no line (GitHub records 0). */
  readonly line: number | undefined;
  /** `notice`, `warning`, or `failure` (an `::error`). */
  readonly level: string;
  readonly title: string;
  readonly message: string;
}

/** The annotations in `gh api --paginate --slurp …/annotations` output (an array of pages). */
export function parseAnnotations(pages: unknown): Annotation[] {
  const out: Annotation[] = [];
  if (!Array.isArray(pages)) return out;
  for (const page of pages as unknown[]) {
    if (!Array.isArray(page)) continue;
    for (const a of page as unknown[]) {
      if (!isRecord(a)) continue;
      const { path, start_line: line, annotation_level: level, title, message } = a;
      if (typeof path !== "string" || typeof level !== "string" || typeof message !== "string") {
        continue;
      }
      out.push({
        path,
        line: typeof line === "number" && line > 0 ? line : undefined,
        level,
        title: typeof title === "string" ? title : "",
        message,
      });
    }
  }
  return out;
}

export interface FlakyObservation {
  readonly format: "structured" | "legacy";
  /** Repo-relative, forward slashes; `undefined` when the annotation names no file. */
  readonly file: string | undefined;
  readonly line: number | undefined;
  /** `describe > … > test`. */
  readonly name: string;
  /** The JUnit failure type (`TimeoutError`, `AssertionError`, …); structured format only. */
  readonly failureType: string | undefined;
}

const LEGACY_PREFIX = "(fail) ";
/** Bun's duration suffix on a `(fail)` line: ` [60001.66ms]`. */
const LEGACY_DURATION = /\s*\[\d+(?:\.\d+)?m?s\]$/;
/** The last parenthesised group is the failure type; the name may carry parentheses of its own. */
const TYPE_SUFFIX = /^(.*\S)\s+\(([^()]+)\)$/;

export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A `Flaky test` warning as an observation, in either format; `undefined` for anything else. */
export function parseFlakyAnnotation(a: Annotation): FlakyObservation | undefined {
  if (a.level !== "warning" || a.title !== FLAKY_TITLE) return undefined;
  const message = oneLine(a.message);
  if (message === "") return undefined;
  if (message.startsWith(LEGACY_PREFIX)) {
    const name = message.slice(LEGACY_PREFIX.length).replace(LEGACY_DURATION, "").trim();
    if (name === "") return undefined;
    return { format: "legacy", file: undefined, line: undefined, name, failureType: undefined };
  }
  const file = a.path === NO_FILE || a.path === "" ? undefined : a.path.replaceAll("\\", "/");
  const typed = TYPE_SUFFIX.exec(message);
  return {
    format: "structured",
    file,
    line: file === undefined ? undefined : a.line,
    name: typed?.[1] ?? message,
    failureType: typed?.[2],
  };
}

export function keyOf(o: { readonly file: string | undefined; readonly name: string }): string {
  return `${o.file ?? ""}\u0000${o.name}`;
}

export interface LegRetry {
  /** The leg needed a retry. */
  readonly retried: boolean;
  /** The retry passed: the leg is green only because of it. */
  readonly masked: boolean;
  /** The flaky tests this leg counts, each once. */
  readonly tests: readonly FlakyObservation[];
  /** Flaky-test annotations NOT counted: the retry gave no verdict on those tests. */
  readonly unverified: number;
}

/** What one leg's annotations say about its retry; `conclusion` is the check run's. */
export function flakyTestsForLeg(
  annotations: readonly Annotation[],
  conclusion: string | null,
): LegRetry {
  const has = (level: string, title: string): boolean =>
    annotations.some((a) => a.level === level && a.title === title);
  // Bun prints each `(fail)` line twice — inline and again in its end-of-run recap — and the
  // legacy loop annotated both.
  const observed = new Map<string, FlakyObservation>();
  for (const a of annotations) {
    const o = parseFlakyAnnotation(a);
    if (o !== undefined && !observed.has(keyOf(o))) observed.set(keyOf(o), o);
  }
  const notHelped = has("warning", NOT_HELPED_TITLE);
  const retried =
    notHelped ||
    has("warning", MASKED_TITLE) ||
    has("warning", LEGACY_UNNAMED_TITLE) ||
    observed.size > 0;
  // The legacy loop printed `Retry masked a failure` last, where the step's 10-warning cap often
  // dropped it — so a leg that retried and ended green is the same fact.
  const masked =
    retried && !notHelped && (has("warning", MASKED_TITLE) || conclusion === "success");
  // A retry that failed without naming one failing test (killed, crashed, an error outside any
  // test) gave no verdict, yet test-with-retry.ts still lists every attempt-1 failure as flaky.
  const inconclusive = notHelped && !has("failure", TEST_FAILED_TITLE);
  const tests = [...observed.values()].filter((o) =>
    o.format === "structured" ? !inconclusive : masked,
  );
  return { retried, masked, tests, unverified: observed.size - tests.length };
}
