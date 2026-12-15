/**
 * Ecosystem-aware dependency version comparison (Phase 12 slice 7, ruling U5).
 *
 * Pure: no index access. Shared by `nimbus deps update` (sections, score) and
 * slice 8's deps-watch, so it lives in `agents/_lib/` (D22(d)).
 *
 * Rules per ecosystem (slice 6's spellings and the `security_finding` key
 * prefixes are both accepted):
 * - `npm`, `cargo`: strict semver (`semver.valid`) after stripping ONE leading
 *   `v` or `=`.
 * - `gomod`, `go`: the leading `v` is required; a trailing `+incompatible` is
 *   dropped; then strict semver (pseudo-versions compare as pre-releases).
 * - `pip`, `pypi`: PEP 440 (`deps-version-pep440.ts`).
 * - Every other ecosystem, a null ecosystem, ranges, lists, SHAs → null.
 *
 * Null is never "equal" or "not fixed": callers send it to `## Gaps`.
 */

import semver, { type SemVer } from "semver";

import {
  compareDigits,
  comparePep440,
  type Pep440Version,
  parsePep440,
} from "./deps-version-pep440.ts";

export type VersionOrder = -1 | 0 | 1;
export type BumpJump = "major" | "minor" | "patch" | "other";

type Rules = "semver" | "go" | "pep440";

function rulesFor(ecosystem: string | null): Rules | null {
  switch (ecosystem?.toLowerCase()) {
    case "npm":
    case "cargo":
      return "semver";
    case "gomod":
    case "go":
      return "go";
    case "pip":
    case "pypi":
      return "pep440";
    default:
      return null;
  }
}

/** semver's own MAX_LENGTH; checked first so no regex ever sees a long string. */
const SEMVER_MAX_LENGTH = 256;
/** One character class, one quantifier: linear. */
const SEMVER_CHARS = /^[0-9][0-9A-Za-z.+-]*$/;
const GO_INCOMPATIBLE = "+incompatible";

function strictSemver(s: string): SemVer | null {
  if (s.length > SEMVER_MAX_LENGTH || !SEMVER_CHARS.test(s)) return null;
  if (semver.valid(s) === null) return null;
  return semver.parse(s);
}

function parseNpmLike(raw: string): SemVer | null {
  const s = raw.startsWith("v") || raw.startsWith("=") ? raw.slice(1) : raw;
  return strictSemver(s);
}

function parseGo(raw: string): SemVer | null {
  if (!raw.startsWith("v")) return null;
  let s = raw.slice(1);
  if (s.endsWith(GO_INCOMPATIBLE)) s = s.slice(0, -GO_INCOMPATIBLE.length);
  if (s.includes("+")) return null;
  return strictSemver(s);
}

/** Both sides parsed by the same rules, so a pair never mixes kinds. */
type ParsedPair =
  | { readonly kind: "semver"; readonly a: SemVer; readonly b: SemVer }
  | { readonly kind: "pep440"; readonly a: Pep440Version; readonly b: Pep440Version };

function parsePair(ecosystem: string | null, a: string, b: string): ParsedPair | null {
  const rules = rulesFor(ecosystem);
  if (rules === null) return null;
  if (rules === "pep440") {
    const pa = parsePep440(a);
    const pb = pa === null ? null : parsePep440(b);
    return pa === null || pb === null ? null : { kind: "pep440", a: pa, b: pb };
  }
  const parse = rules === "go" ? parseGo : parseNpmLike;
  const sa = parse(a);
  const sb = sa === null ? null : parse(b);
  return sa === null || sb === null ? null : { kind: "semver", a: sa, b: sb };
}

function comparePair(p: ParsedPair): VersionOrder {
  return p.kind === "semver" ? semver.compare(p.a, p.b) : comparePep440(p.a, p.b);
}

/** Order of `a` relative to `b`, or null when either is not readable for the ecosystem. */
export function compareVersions(
  ecosystem: string | null,
  a: string,
  b: string,
): VersionOrder | null {
  const pair = parsePair(ecosystem, a, b);
  return pair === null ? null : comparePair(pair);
}

/** Whether the major / minor components differ; null when the jump is not a release jump. */
function majorMinorChanged(p: ParsedPair): readonly [major: boolean, minor: boolean] | null {
  if (p.kind === "semver") return [p.a.major !== p.b.major, p.a.minor !== p.b.minor];
  // An epoch change is a scheme change, not a release jump.
  if (compareDigits(p.a.epoch, p.b.epoch) !== 0) return null;
  const fr = p.a.release;
  const tr = p.b.release;
  return [
    compareDigits(fr[0] ?? "0", tr[0] ?? "0") !== 0,
    compareDigits(fr[1] ?? "0", tr[1] ?? "0") !== 0,
  ];
}

/**
 * The size of an upgrade `from` → `to`. "other" for a downgrade, for equal
 * versions and for a PEP 440 epoch change; null when either side is null or
 * unreadable for the ecosystem.
 */
export function bumpJump(
  ecosystem: string | null,
  from: string | null,
  to: string,
): BumpJump | null {
  if (from === null) return null;
  const pair = parsePair(ecosystem, from, to);
  if (pair === null) return null;
  if (comparePair(pair) >= 0) return "other";
  const mm = majorMinorChanged(pair);
  if (mm === null) return "other";
  if (mm[0]) return "major";
  if (mm[1]) return "minor";
  return "patch";
}

/**
 * Whether a finding's `fixed_version` (one version, or a comma list as Trivy
 * writes it) is fixed by the bump `from` → `to`: true when ANY listed version
 * `f` has `f > from && f <= to`. Null when `from` is null or no listed version
 * is comparable (a Gap); false when at least one is comparable and none falls
 * in the range.
 */
export function isFixedByBump(
  ecosystem: string | null,
  fixedVersionText: string,
  from: string | null,
  to: string,
): boolean | null {
  if (from === null) return null;
  let decidable = false;
  for (const part of fixedVersionText.split(",")) {
    const f = part.trim();
    if (f === "") continue;
    const aboveFrom = compareVersions(ecosystem, f, from);
    const atMostTo = compareVersions(ecosystem, f, to);
    if (aboveFrom === null || atMostTo === null) continue;
    decidable = true;
    if (aboveFrom > 0 && atMostTo <= 0) return true;
  }
  return decidable ? false : null;
}
