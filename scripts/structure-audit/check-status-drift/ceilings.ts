/** The invariant, static-rule and schema ceilings: what the code says, and the ranges docs quote. */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readDocSet } from "../doc-sets.ts";
import { readInvariantsSource } from "../invariants-source.ts";
import { read } from "./repo-files.ts";

/**
 * Surfaces that state an invariant or static-rule CEILING AS A RANGE — `I1–I38`, `I1–I27, I29–I38`,
 * `D10–D28` — rather than in the "invariants through I<N>" phrasing the loop above matches.
 *
 * This list exists because the range form is how the ceiling is actually written almost everywhere,
 * and the narrower phrasing check caught NONE of the ten stale copies found while shipping I38:
 * seven were ranges in these files, and the gate's silence was evidence about its scan set rather
 * than about the claims. The header's warning about ambiguity still holds and is why this stays a
 * RANGE check — a bare count like "32 live security invariants" is deliberately NOT matched, since
 * the live count is not the ceiling whenever a number is reserved. I28 was reserved until the capture
 * sink landed; a number can be reserved again, so the live count is never assumed to equal the ceiling.
 *
 * The list is an ALLOW-list, so anything absent is simply unscanned rather than actively
 * excluded. These are the ones deliberately left off, because rewriting them would falsify a
 * record rather than de-rot a claim:
 *   - `docs/CHANGELOG.md` — a dated record, per release. (`docs/superpowers/**` was listed here
 *     for the same reason until 2026-09-11, when the delivered plans and specs were pruned from
 *     HEAD; the entry went with them rather than staying behind naming nothing.)
 *   - `*.test.ts` — fixtures that assert on stale values on purpose.
 *   - `scripts/structure-audit/check-nimbus-invariants.ts` — the D-rule source of truth itself.
 *
 * Only the HIGHEST range in a file is compared, so a file carrying a correct `I1-I40` and a
 * stale `I1-I25` elsewhere passes. That is the cost of accepting the split form `I1-I27, I29-I40`,
 * where flagging a lower bound would make the honest phrasing unwritable.
 *
 * A listed file that does not exist is skipped rather than reported: unlike the three required
 * status surfaces, these are optional and a fork may not carry them.
 */
const CEILING_RANGE_SURFACES: readonly string[] = [
  "CLAUDE.md",
  "GEMINI.md",
  "docs/architecture.md",
  "docs/README.md",
  "docs/SECURITY-INVARIANTS.md",
  "docs/SECURITY.md",
  "docs/shipped.md",
  "docs/testing.md",
  ".github/SECURITY.md",
  ".coderabbit.yaml",
  ".claude/commands/nimbus-file-map.md",
  ".claude/commands/nimbus-commands.md",
  ".claude/commands/nimbus-tool-output-envelope.md",
];

/**
 * The highest static rule `D<N>` the auditor (entry point plus `invariants/`) implements. Derived
 * from the code, as the invariant ceiling is from `security-invariants/`: a rule documented but not
 * implemented is the drift this gate exists to catch, so the prose is checked against the code.
 */
export function canonicalStaticRule(repoRoot: string): number | undefined {
  if (!existsSync(join(repoRoot, "scripts/structure-audit/check-nimbus-invariants.ts")))
    return undefined;
  return maxCapture(readInvariantsSource(repoRoot), /\bD(\d+)\b/g);
}

/**
 * Every `X<a>–X<b>` range in `text` must end at `ceiling`. The UPPER bound is what a range asserts,
 * and only the highest one is compared — `I1–I27, I29–I38` is two ranges stating one ceiling, and
 * flagging `I27` there would make the honest split form unwritable.
 */
function rangeErrors(rel: string, text: string, letter: "I" | "D", ceiling: number): string[] {
  // Note the capture: only the UPPER bound is captured, so `maxCapture`'s group-1 read is the end
  // of the range and not its start. Capturing both and reading group 1 would compare `I1` against
  // the ceiling and report every correct range as stale.
  const re = new RegExp(`\\b${letter}\\d+\\s*[–—-]\\s*${letter}(\\d+)\\b`, "g");
  const highest = maxCapture(text, re);
  if (highest === undefined || highest === ceiling) return [];
  return [
    `${rel}: "${letter}…–${letter}${highest}" is stale — canonical highest ${
      letter === "I" ? "invariant" : "static rule"
    } is ${letter}${ceiling}`,
  ];
}

export function checkCeilingRanges(repoRoot: string, invI: number | undefined): string[] {
  const out: string[] = [];
  const maxD = canonicalStaticRule(repoRoot);
  for (const rel of CEILING_RANGE_SURFACES) {
    if (!existsSync(join(repoRoot, rel))) continue;
    const text = readDocSet(repoRoot, rel);
    if (invI !== undefined) out.push(...rangeErrors(rel, text, "I", invI));
    if (maxD !== undefined) out.push(...rangeErrors(rel, text, "D", maxD));
  }
  return out;
}

/** Highest integer captured by `re` (global, one capture group) across `text`. */
export function maxCapture(text: string, re: RegExp): number | undefined {
  let max: number | undefined;
  for (const m of text.matchAll(re)) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && (max === undefined || n > max)) max = n;
  }
  return max;
}

export function canonicalSchema(repoRoot: string): { value: number; errors: string[] } {
  const errors: string[] = [];
  const src = read(repoRoot, "packages/gateway/src/index/local-index.ts");
  const m = src.match(/CURRENT_SCHEMA_VERSION\s*=\s*(\d+)/);
  if (!m) {
    errors.push("could not find CURRENT_SCHEMA_VERSION in local-index.ts");
    return { value: -1, errors };
  }
  const value = Number(m[1]);

  // Cross-check: the highest `…-v<N>-sql.ts` migration file must equal the constant.
  const indexDir = join(repoRoot, "packages/gateway/src/index");
  const migrationMax = readdirSync(indexDir)
    .map((f) => f.match(/v(\d+)-sql\.ts$/)?.[1])
    .filter((x): x is string => x !== undefined)
    .map(Number)
    .reduce((a, b) => Math.max(a, b), -1);
  if (migrationMax >= 0 && migrationMax !== value) {
    errors.push(
      `CURRENT_SCHEMA_VERSION (${value}) != highest migration file …-v${migrationMax}-sql.ts — one of them is stale`,
    );
  }
  return { value, errors };
}

export function canonicalInvariant(repoRoot: string): { value: number; errors: string[] } {
  const errors: string[] = [];
  const dirRel = "packages/gateway/src/security-invariants";
  if (existsSync(join(repoRoot, `${dirRel}.test.ts`))) {
    errors.push(
      `${dirRel}.test.ts still exists: the invariant tests live one file per invariant in ${dirRel}/`,
    );
  }
  const dirAbs = join(repoRoot, dirRel);
  const files = existsSync(dirAbs)
    ? readdirSync(dirAbs)
        .filter((f) => f.endsWith(".test.ts"))
        .sort()
    : [];
  if (files.length === 0) {
    errors.push(`no *.test.ts files under ${dirRel}/`);
    return { value: -1, errors };
  }
  const test = files.map((f) => read(repoRoot, `${dirRel}/${f}`)).join("\n");
  const value = maxCapture(test, /\bI(\d{1,2})\b/g);
  if (value === undefined) {
    errors.push(
      "could not find any I<N> reference under packages/gateway/src/security-invariants/",
    );
    return { value: -1, errors };
  }
  return { value, errors };
}
