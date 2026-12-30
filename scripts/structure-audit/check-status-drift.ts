#!/usr/bin/env bun

/**
 * audit:status-drift — keeps the human-facing "status surfaces" (CLAUDE.md,
 * GEMINI.md, docs/architecture.md, docs/SECURITY-INVARIANTS.md) in sync with the
 * two canonical numbers that drift every release+slice: the highest security
 * invariant (`I<N>`) and the SQLite schema version (`V<N>`).
 *
 * Canonical sources (code, not prose):
 *   - schema   → `CURRENT_SCHEMA_VERSION` in packages/gateway/src/index/local-index.ts
 *               (cross-checked against the highest `v<N>-*.ts` migration file)
 *   - invariant→ the highest `I<N>` referenced in
 *               packages/gateway/src/security-invariants/ (one `*.test.ts` per invariant)
 *
 * The check is intentionally narrow: it only matches the unambiguous *ceiling*
 * phrasings ("invariants through I<N>", "schema V<N>", the SECURITY-INVARIANTS
 * "## I<N>" headings + "Current ceiling" line) so legitimate references to
 * individual older invariants / migrations never false-positive.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { auditAllowlistSize } from "./check-status-drift/allowlist.ts";
import {
  canonicalInvariant,
  canonicalSchema,
  checkCeilingRanges,
  maxCapture,
} from "./check-status-drift/ceilings.ts";
import { auditLanAdmittedSet } from "./check-status-drift/lan-admitted.ts";
import { auditWriteRouteSurface } from "./check-status-drift/write-routes.ts";
import { readDocSet, splitDocIssues } from "./doc-sets.ts";

export { canonicalStaticRule } from "./check-status-drift/ceilings.ts";

export interface AuditResult {
  ok: boolean;
  errors: string[];
}

export function auditStatusDrift(repoRoot: string): AuditResult {
  const errors: string[] = [];

  const schema = canonicalSchema(repoRoot);
  const invariant = canonicalInvariant(repoRoot);
  errors.push(...schema.errors, ...invariant.errors);
  const schemaV = schema.value;
  const invI = invariant.value;

  // Surfaces that carry the ceiling phrasings + which checks apply to each.
  const surfaces = ["CLAUDE.md", "GEMINI.md", "docs/architecture.md"] as const;

  for (const rel of surfaces) {
    if (!existsSync(join(repoRoot, rel))) {
      errors.push(`${rel}: status surface missing`);
      continue;
    }
    const text = readDocSet(repoRoot, rel);

    // "invariants through I<N>"
    for (const m of text.matchAll(/invariants?\s+through\s+I(\d+)/gi)) {
      if (Number(m[1]) !== invI) {
        errors.push(
          `${rel}: "invariants through I${m[1]}" is stale — canonical highest invariant is I${invI}`,
        );
      }
    }
    // "schema V<N>"
    for (const m of text.matchAll(/\bschema\s+V(\d+)/gi)) {
      if (Number(m[1]) !== schemaV) {
        errors.push(`${rel}: "schema V${m[1]}" is stale — canonical schema is V${schemaV}`);
      }
    }
  }

  errors.push(...splitDocIssues(repoRoot));
  errors.push(...checkCeilingRanges(repoRoot, invI));

  // docs/SECURITY-INVARIANTS.md — the canonical invariant doc.
  const secInvRel = "docs/SECURITY-INVARIANTS.md";
  if (existsSync(join(repoRoot, secInvRel))) {
    const sec = readDocSet(repoRoot, secInvRel);
    // Highest "I<N>" heading, a page title or a section (line-anchored — ignores inline `## I28` examples).
    const headingMax = maxCapture(sec, /^#{1,6}\s+I(\d+)\b/gm);
    if (headingMax !== undefined && headingMax !== invI) {
      errors.push(`${secInvRel}: highest "I${headingMax}" heading != canonical invariant I${invI}`);
    }
    // "Current ceiling: invariants I1–I<N>"
    for (const m of sec.matchAll(/Current ceiling[^\n]*?I1[–—-]I?(\d+)/gi)) {
      if (Number(m[1]) !== invI) {
        errors.push(
          `${secInvRel}: "Current ceiling … I1–I${m[1]}" is stale — canonical is I${invI}`,
        );
      }
    }
  } else {
    errors.push(`${secInvRel}: status surface missing`);
  }

  // Claims the docs make about code that can be DERIVED, rather than ceiling numbers. Each one
  // had drifted, and each drifted silently because nothing read the two sides against each other.
  errors.push(...auditWriteRouteSurface(repoRoot));
  errors.push(...auditAllowlistSize(repoRoot));
  errors.push(...auditLanAdmittedSet(repoRoot));

  return { ok: errors.length === 0, errors };
}

if (import.meta.main) {
  const result = auditStatusDrift(process.cwd());
  if (!result.ok) {
    for (const err of result.errors) console.error(`audit:status-drift: ${err}`);
    console.error(
      "\naudit:status-drift: FAILED — update the status surfaces above to match the canonical invariant/schema numbers.",
    );
    process.exit(1);
  }
  console.log("audit:status-drift: OK");
}
