/** Which files the census reads as production code, and which of them as writers. */

import { WRITER_EXCLUDE, WRITER_INCLUDE } from "./writer-emissions.ts";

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
export function isWriterFile(relPath: string): boolean {
  const included = WRITER_INCLUDE.some(
    (prefix) => relPath === prefix || relPath.startsWith(prefix),
  );
  if (!included || !isProductionFile(relPath)) return false;
  return !WRITER_EXCLUDE.some((marker) => relPath.includes(marker));
}
