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

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readInvariantsSource } from "./invariants-source.ts";
import { servedFederationMethods } from "./lan-served-methods.ts";

export interface AuditResult {
  ok: boolean;
  errors: string[];
}

function read(repoRoot: string, rel: string): string {
  return readFileSync(join(repoRoot, rel), "utf8");
}

/**
 * Read every path, or return undefined if ANY is absent.
 *
 * The derived checks below compare a doc against code, so they are meaningless unless both sides
 * are present — and this module's own unit tests build minimal fixture repos containing only the
 * status surfaces. Returning undefined lets a derived check opt out on such a tree instead of
 * throwing ENOENT and taking the ceiling checks down with it. The real repo has every file, and
 * `audit:doc-refs` independently fails if a cited path stops existing, so opting out here cannot
 * silently disable the check in production.
 */
function readAll(repoRoot: string, rels: readonly string[]): string[] | undefined {
  const out: string[] = [];
  for (const rel of rels) {
    if (!existsSync(join(repoRoot, rel))) return undefined;
    out.push(read(repoRoot, rel));
  }
  return out;
}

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

function checkCeilingRanges(repoRoot: string, invI: number | undefined): string[] {
  const out: string[] = [];
  const maxD = canonicalStaticRule(repoRoot);
  for (const rel of CEILING_RANGE_SURFACES) {
    if (!existsSync(join(repoRoot, rel))) continue;
    const text = read(repoRoot, rel);
    if (invI !== undefined) out.push(...rangeErrors(rel, text, "I", invI));
    if (maxD !== undefined) out.push(...rangeErrors(rel, text, "D", maxD));
  }
  return out;
}

/** Highest integer captured by `re` (global, one capture group) across `text`. */
function maxCapture(text: string, re: RegExp): number | undefined {
  let max: number | undefined;
  for (const m of text.matchAll(re)) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && (max === undefined || n > max)) max = n;
  }
  return max;
}

function canonicalSchema(repoRoot: string): { value: number; errors: string[] } {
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

function canonicalInvariant(repoRoot: string): { value: number; errors: string[] } {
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

/**
 * Spelled-out forms used for counts, so "twelve entries" can be checked.
 *
 * One through nine were missing, and that was invisible in BOTH directions. A doc spelling a
 * small count ("Two entries") matched no pattern, so `statesWriteRouteCount` never attributed
 * the claim and the count was never checked at all — a stale claim passed in silence. And once
 * the pattern did match it, `SPELLED[2]` was `undefined`, which the comparison read as "stale"
 * and reported a false drift. A guard that cannot see a claim does not fail; it passes.
 */
const SPELLED: Readonly<Record<number, string>> = {
  1: "one",
  2: "two",
  3: "three",
  4: "four",
  5: "five",
  6: "six",
  7: "seven",
  8: "eight",
  9: "nine",
  10: "ten",
  11: "eleven",
  12: "twelve",
  13: "thirteen",
  14: "fourteen",
  15: "fifteen",
  16: "sixteen",
  17: "seventeen",
  18: "eighteen",
  19: "nineteen",
  20: "twenty",
};

/**
 * I13 — the HTTP write surface, enumerated in two docs and hand-maintained in both.
 *
 * `docs/SECURITY-INVARIANTS.md` said "twelve entries" and stated the test contract as
 * `WRITE_ROUTE_ALLOWLIST.length === 12`; `docs/cli-reference.md` said "one of the twelve routes"
 * and printed a table headed "the complete WRITE_ROUTE_ALLOWLIST" listing 12 of them. The code and
 * its enforcement test had said 14 since `POST /v1/agents/{agent}` and `POST /v1/items/fetch`
 * landed. Nothing read the two sides against each other, which is the only reason a doc can call
 * itself complete while omitting the two most recently added — and most contested — routes.
 */
/**
 * Docs that commit to something about the I13 write surface.
 *
 * `enumerates` marks the ones that CLAIM to list every route, and only those get the per-route
 * presence check — `nimbus-federation-identity.md` states a count in passing and names no routes,
 * so demanding all fourteen there would flag a document that is not lying about anything.
 *
 * The two skills were added after both drifted while the two `docs/` files were being kept
 * honest by this gate: `nimbus-http-write-surface.md` — the file the checklist tells contributors
 * to read BEFORE adding a route — said "Fourteen entries" over a code block listing twelve, and
 * `nimbus-federation-identity.md` said "3 of 6 routes". A gate scoped to `docs/` cannot see the
 * `.claude/` copy of the same claim.
 */
const WRITE_SURFACE_DOCS: readonly { readonly rel: string; readonly enumerates: boolean }[] = [
  { rel: "docs/SECURITY-INVARIANTS.md", enumerates: true },
  { rel: "docs/cli-reference.md", enumerates: true },
  { rel: ".claude/commands/nimbus-http-write-surface.md", enumerates: true },
  { rel: ".claude/commands/nimbus-federation-identity.md", enumerates: false },
];

/**
 * DERIVED from `SPELLED`, never written out beside it. The two were hand-kept copies before, and
 * a second copy is exactly how a list goes stale — here both copies stopped at ten together.
 * Longest-first so the alternation never settles on a prefix of a longer word ("nine" inside
 * "nineteen"); a tie is broken alphabetically so the pattern is stable across runs.
 */
const COUNT_WORD = Object.values(SPELLED)
  .sort((a, b) => b.length - a.length || a.localeCompare(b))
  .join("|");

/** Numeric and spelled forms alike — "3 of 6 routes" went stale in exactly the numeric form. */
const STATED_COUNT_RE = new RegExp(`\\b(${COUNT_WORD}|\\d+)\\s+(?:entries|routes)\\b`, "gi");

/**
 * Does this line commit to a count of write routes?
 *
 * Two shapes: the count sits on a line that names `WRITE_ROUTE_ALLOWLIST`, or the line OPENS with
 * the count ("Fourteen entries (…)"), which is how the skill introduces its code block — there the
 * constant name is on the next line, inside the fence.
 */
function statesWriteRouteCount(line: string): boolean {
  return (
    line.includes("WRITE_ROUTE_ALLOWLIST") ||
    new RegExp(`^(${COUNT_WORD}|\\d+)\\s+(?:entries|routes)\\b`, "i").test(line)
  );
}

function auditWriteRouteSurface(repoRoot: string): string[] {
  const errors: string[] = [];
  const sources = readAll(repoRoot, [
    "packages/gateway/src/ipc/http-write-routes/allowlist.ts",
    ...WRITE_SURFACE_DOCS.map((d) => d.rel),
  ]);
  if (sources === undefined) return [];
  const src = sources[0] as string;
  const frozen = /WRITE_ROUTE_ALLOWLIST[^=]*=\s*Object\.freeze\(\[([\s\S]*?)\]\s*\)/.exec(src);
  if (frozen?.[1] === undefined) {
    return ["could not find WRITE_ROUTE_ALLOWLIST in ipc/http-write-routes/allowlist.ts"];
  }
  // Each entry is a `ROUTE_*` const; resolve each to its literal route string.
  const names = [...frozen[1].matchAll(/ROUTE_[A-Z_0-9]+/g)].map((m) => m[0]);
  const routes: string[] = [];
  for (const name of names) {
    const lit = new RegExp(`const ${name}\\s*=\\s*"([^"]+)"`).exec(src);
    if (lit?.[1] === undefined) errors.push(`${name}: could not resolve its route literal`);
    else routes.push(lit[1]);
  }
  if (routes.length === 0) return [...errors, "resolved zero write routes — the scan is broken"];

  const word = SPELLED[routes.length];
  for (const { rel, enumerates } of WRITE_SURFACE_DOCS) {
    const text = read(repoRoot, rel);
    // A stated count, spelled or numeric, must match — but ONLY where the sentence is about this
    // allowlist. Scanning the whole document flags "Eleven entries" in the I7 section, which
    // counts renderer-allowlist additions and has nothing to do with write routes. Attributing
    // the claim (see `statesWriteRouteCount`) is what keeps that separation.
    for (const line of text.split("\n")) {
      if (!statesWriteRouteCount(line)) continue;
      for (const m of line.matchAll(new RegExp(STATED_COUNT_RE.source, "gi"))) {
        const stated = m[1]?.toLowerCase() ?? "";
        const matches = /^\d+$/.test(stated)
          ? Number(stated) === routes.length
          : word !== undefined && stated === word;
        if (!matches) {
          errors.push(
            `${rel}: "${m[0]}" is stale — WRITE_ROUTE_ALLOWLIST has ${routes.length}${word === undefined ? "" : ` (${word})`}`,
          );
        }
      }
    }
    for (const m of text.matchAll(/WRITE_ROUTE_ALLOWLIST\.length\s*===\s*(\d+)/g)) {
      if (Number(m[1]) !== routes.length) {
        errors.push(
          `${rel}: states "WRITE_ROUTE_ALLOWLIST.length === ${m[1]}" — the real length is ${routes.length}`,
        );
      }
    }
    // Every route must be named in the section that CLAIMS to enumerate them all — not merely
    // somewhere in the file. `cli-reference.md` heads a table "the complete WRITE_ROUTE_ALLOWLIST"
    // and also mentions individual routes elsewhere (the token-scope table names
    // `POST /v1/items/fetch`), so a document-wide `includes` reports clean while the "complete"
    // table is missing an entry — which is exactly the state it was in.
    if (!enumerates) continue;
    const scope = enumerationScope(rel, text);
    const missing = routes.filter((r) => !scope.includes(r));
    if (missing.length > 0) {
      errors.push(`${rel}: write route(s) missing from the enumeration: ${missing.join(", ")}`);
    }
  }
  return errors;
}

/**
 * The slice of a doc that claims to list every write route.
 *
 * For `cli-reference.md` that is the table under the "**Write endpoints**" heading, up to the
 * paragraph that follows it. For `nimbus-http-write-surface.md` it is the transcribed
 * `Object.freeze([…])` block — narrowing matters there for the same reason it does in
 * `cli-reference.md`: that skill also carries a per-route auth table, so a document-wide
 * `includes` finds `POST /v1/agents/{agent}` in the table and reports the transcribed constant
 * complete while it is two entries short. Measured: with whole-file scope, deleting both new
 * routes from the code block left this gate green.
 *
 * Everywhere else the whole file, since `SECURITY-INVARIANTS.md` enumerates them inline in two
 * places.
 */
function enumerationScope(rel: string, text: string): string {
  if (rel.endsWith("nimbus-http-write-surface.md")) {
    const m = /WRITE_ROUTE_ALLOWLIST[^=]*=\s*Object\.freeze\(\[([\s\S]*?)\]\s*\)/.exec(text);
    return m?.[1] ?? text;
  }
  if (!rel.endsWith("cli-reference.md")) return text;
  const start = text.indexOf("**Write endpoints**");
  if (start === -1) return text;
  const end = text.indexOf("\nAll read endpoints", start);
  return end === -1 ? text.slice(start) : text.slice(start, end);
}

/**
 * I7 — `allowlist_exact_size`. The Rust `assert_eq!` is canonical; the prose ledger in
 * `SECURITY-INVARIANTS.md` names the current value and had fallen one behind it.
 */
function auditAllowlistSize(repoRoot: string): string[] {
  const sources = readAll(repoRoot, [
    "packages/ui/src-tauri/src/gateway_bridge.rs",
    "docs/SECURITY-INVARIANTS.md",
  ]);
  if (sources === undefined) return [];
  const rs = sources[0] as string;
  const asserted = /ALLOWED_METHODS\.len\(\),\s*(\d+)/.exec(rs)?.[1];
  if (asserted === undefined) return ["could not find the ALLOWED_METHODS.len() assertion"];
  const errors: string[] = [];
  const sec = read(repoRoot, "docs/SECURITY-INVARIANTS.md");
  for (const m of sec.matchAll(/(\d+),?\s*the current `allowlist_exact_size`/gi)) {
    if (m[1] !== asserted) {
      errors.push(
        `docs/SECURITY-INVARIANTS.md: "the current allowlist_exact_size" is ${m[1]} — gateway_bridge.rs asserts ${asserted}`,
      );
    }
  }
  errors.push(...auditAllowlistSkill(repoRoot, asserted));
  return errors;
}

const TAURI_ALLOWLIST_SKILL = ".claude/commands/nimbus-tauri-allowlist.md";

/**
 * The same I7 count, as the `nimbus-tauri-allowlist` skill states it — twice, in two phrasings:
 * "Currently N entries" and "`ALLOWED_METHODS.len() == N`". The skill tells its reader to verify
 * against the Rust constant rather than trust the number, which is exactly the instruction an AI
 * assistant skips; a stale number there is proposed back as fact.
 *
 * Both phrasings are REQUIRED to be present, not merely checked when found: a rewording that drops
 * one would otherwise turn this into a check that can never fail. Absent skill file (a fixture
 * repo) opts out, as every derived check here does — `audit:doc-refs` is what fails if the real
 * repo stops having it.
 */
function auditAllowlistSkill(repoRoot: string, asserted: string): string[] {
  const sources = readAll(repoRoot, [TAURI_ALLOWLIST_SKILL]);
  if (sources === undefined) return [];
  const skill = sources[0] as string;
  const errors: string[] = [];
  const phrasings: ReadonlyArray<readonly [string, RegExp]> = [
    ['"Currently N entries"', /\bCurrently (\d+) entries\b/g],
    ["`ALLOWED_METHODS.len() == N`", /(?<![A-Za-z_])ALLOWED_METHODS\.len\(\)\s*==\s*(\d+)/g],
  ];
  for (const [label, re] of phrasings) {
    const hits = [...skill.matchAll(re)];
    if (hits.length === 0) {
      errors.push(
        `${TAURI_ALLOWLIST_SKILL}: no ${label} statement found — the allowlist count check cannot run`,
      );
      continue;
    }
    for (const m of hits) {
      if (m[1] !== asserted) {
        errors.push(
          `${TAURI_ALLOWLIST_SKILL}: ${label} says ${m[1]} — gateway_bridge.rs asserts ${asserted}`,
        );
      }
    }
  }
  return errors;
}

/**
 * I17 — which federation methods a paired peer can actually reach.
 *
 * `FORBIDDEN_OVER_LAN` is a DENYLIST, so the admitted set is "every served handler minus the
 * listed ones" and it grows silently whenever a handler is added. Both the I17 section and a
 * comment in `lan-rpc.ts` claimed the admitted set was `federation.query` + `federation.expertise`
 * — two methods, when the real answer was thirteen including `invoke`, `preflight` and `purge`.
 * The prose was the only place the admitted set was written down, and it was wrong by eleven.
 */
function auditLanAdmittedSet(repoRoot: string): string[] {
  const sources = readAll(repoRoot, [
    "packages/gateway/src/ipc/lan-rpc.ts",
    "packages/gateway/src/ipc/federation-rpc.ts",
    "docs/SECURITY-INVARIANTS.md",
    "packages/gateway/src/federation/federation-server.ts",
  ]);
  if (sources === undefined) return [];
  const [lan, facade, , server] = sources as [string, string, string, string];
  // A split module is read whole: a handler key in a module the facade imports from its own folder
  // is served as much as one written in the facade.
  const parts = [...facade.matchAll(/from "\.\/(federation-rpc\/[^"]+\.ts)"/g)].map((m) =>
    read(repoRoot, `packages/gateway/src/ipc/${m[1] as string}`),
  );
  const fed = [facade, ...parts].join("\n");
  const forbidden = new Set(
    [...lan.matchAll(/"(federation(?:\.[A-Za-z]+)*)"/g)].map((m) => m[1] as string),
  );
  const served = servedFederationMethods(fed, server);
  if (served.length === 0) return ["resolved zero federation handlers — the scan is broken"];
  const admitted = forbidden.has("federation")
    ? []
    : served.filter((h) => !forbidden.has(h)).sort();

  const errors: string[] = [];
  const word = SPELLED[admitted.length];
  for (const [rel, text] of [
    ["docs/SECURITY-INVARIANTS.md", read(repoRoot, "docs/SECURITY-INVARIANTS.md")],
    ["packages/gateway/src/ipc/lan-rpc.ts", lan],
  ] as const) {
    // The specific false claim, in either of the two phrasings it appeared in.
    if (
      /only\s+`?federation\.query`?\s*(?:\/|and)\s*`?federation\.expertise`?\s+are\s+(?:admitted|answerable)/i.test(
        text,
      )
    ) {
      errors.push(
        `${rel}: claims only federation.query + federation.expertise are reachable over LAN — ${admitted.length}${word === undefined ? "" : ` (${word})`} are: ${admitted.join(", ")}`,
      );
    }
    // And the stated SIZE, wherever the prose commits to one. Catching only the retired phrasing
    // would leave its replacement free to go stale the moment a fourteenth handler lands — the
    // same failure one step along, and the reason the old sentence was wrong by eleven.
    // Anchored on the BOLD count, which is how the authoritative figure is written. Matching every
    // number word on the line instead flags the prose around it — "the first two of those", "wrong
    // by eleven methods" — and a check that fires on its own explanation gets deleted, not obeyed.
    for (const m of text.matchAll(
      /admitted set[^\n]*?\*\*(two|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\*\*/gi,
    )) {
      if (word !== undefined && m[1]?.toLowerCase() !== word) {
        errors.push(
          `${rel}: the LAN-admitted set is stated as "${m[1]}" — ${admitted.length} (${word}) are admitted: ${admitted.join(", ")}`,
        );
      }
    }
  }
  return errors;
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
    const text = read(repoRoot, rel);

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

  errors.push(...checkCeilingRanges(repoRoot, invI));

  // docs/SECURITY-INVARIANTS.md — the canonical invariant doc.
  const secInvRel = "docs/SECURITY-INVARIANTS.md";
  if (existsSync(join(repoRoot, secInvRel))) {
    const sec = read(repoRoot, secInvRel);
    // Highest "## I<N>" heading (line-anchored — ignores inline `## I28` examples).
    const headingMax = maxCapture(sec, /^#{1,6}\s+I(\d+)\b/gm);
    if (headingMax !== undefined && headingMax !== invI) {
      errors.push(
        `${secInvRel}: highest "## I${headingMax}" heading != canonical invariant I${invI}`,
      );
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
