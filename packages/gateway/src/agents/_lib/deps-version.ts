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
 * In every ecosystem a version string longer than 128 characters, or one with
 * a numeric identifier above Number.MAX_SAFE_INTEGER, is unreadable (null).
 * Null is never "equal", "fixed" or "not fixed": callers send it to `## Gaps`.
 */

import semver, { type SemVer } from "semver";

import {
  compareDigits,
  comparePep440,
  MAX_SAFE_DIGITS,
  type Pep440Version,
  parsePep440,
} from "./deps-version-pep440.ts";

export type VersionOrder = -1 | 0 | 1;
export type BumpJump = "major" | "minor" | "patch" | "other";

/** Longer version strings are unreadable in every ecosystem, checked before any parsing. */
export const MAX_VERSION_LENGTH = 128;
/** A `fixed_version` comma list with more entries than this is unreadable. */
export const MAX_FIXED_VERSION_ENTRIES = 50;

/** One ecosystem's parse / compare / jump rules over its own parsed type. */
interface Scheme<T> {
  readonly parse: (raw: string) => T | null;
  readonly compare: (a: T, b: T) => VersionOrder;
  /** Whether the major / minor components differ; null when not a release jump. */
  readonly changed: (a: T, b: T) => readonly [major: boolean, minor: boolean] | null;
}

/** One character class, one quantifier: linear. */
const SEMVER_CHARS = /^[0-9][0-9A-Za-z.+-]*$/;
const DIGITS_ONLY = /^[0-9]+$/;
const GO_INCOMPATIBLE = "+incompatible";

/**
 * `semver` keeps a numeric pre-release identifier above its safe range as a
 * string, then compares it through `Number`, so two such identifiers can
 * collapse to equal. Treat the version as unreadable instead.
 */
function hasUnsafePrerelease(v: SemVer): boolean {
  return v.prerelease.some(
    (id) =>
      typeof id === "string" && DIGITS_ONLY.test(id) && compareDigits(id, MAX_SAFE_DIGITS) > 0,
  );
}

function strictSemver(s: string): SemVer | null {
  if (!SEMVER_CHARS.test(s) || semver.valid(s) === null) return null;
  const v = semver.parse(s);
  return v === null || hasUnsafePrerelease(v) ? null : v;
}

const semverChanged = (a: SemVer, b: SemVer): readonly [boolean, boolean] => [
  a.major !== b.major,
  a.minor !== b.minor,
];

const NPM_SCHEME: Scheme<SemVer> = {
  parse: (raw) => strictSemver(raw.startsWith("v") || raw.startsWith("=") ? raw.slice(1) : raw),
  compare: (a, b) => semver.compare(a, b),
  changed: semverChanged,
};

const GO_SCHEME: Scheme<SemVer> = {
  parse: (raw) => {
    if (!raw.startsWith("v")) return null;
    let s = raw.slice(1);
    if (s.endsWith(GO_INCOMPATIBLE)) s = s.slice(0, -GO_INCOMPATIBLE.length);
    return s.includes("+") ? null : strictSemver(s);
  },
  compare: (a, b) => semver.compare(a, b),
  changed: semverChanged,
};

const PEP440_SCHEME: Scheme<Pep440Version> = {
  parse: parsePep440,
  compare: comparePep440,
  changed: (a, b) => {
    // An epoch change is a scheme change, not a release jump.
    if (compareDigits(a.epoch, b.epoch) !== 0) return null;
    return [
      compareDigits(a.release[0] ?? "0", b.release[0] ?? "0") !== 0,
      compareDigits(a.release[1] ?? "0", b.release[1] ?? "0") !== 0,
    ];
  },
};

/** Runs `run` with the ecosystem's scheme; null for an ecosystem that is not compared. */
function withScheme<R>(ecosystem: string | null, run: <T>(scheme: Scheme<T>) => R): R | null {
  switch (ecosystem?.toLowerCase()) {
    case "npm":
    case "cargo":
      return run(NPM_SCHEME);
    case "gomod":
    case "go":
      return run(GO_SCHEME);
    case "pip":
    case "pypi":
      return run(PEP440_SCHEME);
    default:
      return null;
  }
}

/** The length cap applies before any parser sees the string. */
function parseCapped<T>(scheme: Scheme<T>, raw: string): T | null {
  return raw.length > MAX_VERSION_LENGTH ? null : scheme.parse(raw);
}

function compareWith<T>(scheme: Scheme<T>, a: string, b: string): VersionOrder | null {
  const pa = parseCapped(scheme, a);
  const pb = pa === null ? null : parseCapped(scheme, b);
  return pa === null || pb === null ? null : scheme.compare(pa, pb);
}

/** Order of `a` relative to `b`, or null when either is not readable for the ecosystem. */
export function compareVersions(
  ecosystem: string | null,
  a: string,
  b: string,
): VersionOrder | null {
  return withScheme(ecosystem, (s) => compareWith(s, a, b));
}

function jumpWith<T>(scheme: Scheme<T>, from: string, to: string): BumpJump | null {
  const pf = parseCapped(scheme, from);
  const pt = pf === null ? null : parseCapped(scheme, to);
  if (pf === null || pt === null) return null;
  if (scheme.compare(pf, pt) >= 0) return "other";
  const changed = scheme.changed(pf, pt);
  if (changed === null) return "other";
  if (changed[0]) return "major";
  return changed[1] ? "minor" : "patch";
}

/**
 * The size of an upgrade `from` → `to`. "other" for a downgrade, for equal
 * versions and for a PEP 440 epoch change; null when either side is null or
 * unreadable for the ecosystem. Plain components, no caret-style 0.x rule:
 * `0.1.0 → 0.2.0` is "minor" even though npm treats it as breaking.
 */
export function bumpJump(
  ecosystem: string | null,
  from: string | null,
  to: string,
): BumpJump | null {
  if (from === null) return null;
  return withScheme(ecosystem, (s) => jumpWith(s, from, to));
}

function fixedWith<T>(
  scheme: Scheme<T>,
  entries: readonly string[],
  from: string,
  to: string,
): boolean | null {
  const pf = parseCapped(scheme, from);
  const pt = pf === null ? null : parseCapped(scheme, to);
  if (pf === null || pt === null) return null;
  let unreadable = false;
  for (const entry of entries) {
    const f = parseCapped(scheme, entry.trim());
    if (f === null) {
      unreadable = true;
      continue;
    }
    if (scheme.compare(f, pf) > 0 && scheme.compare(f, pt) <= 0) return true;
  }
  return unreadable ? null : false;
}

/**
 * Whether a finding's `fixed_version` (one version, or a comma list as Trivy
 * writes it) is fixed by the bump `from` → `to`:
 * - true when ANY readable listed version `f` has `f > from && f <= to`;
 * - otherwise null (a Gap) when `from` is null, `from` or `to` is unreadable,
 *   ANY listed entry is unreadable (it could be the fix), or the list has more
 *   than `MAX_FIXED_VERSION_ENTRIES` entries;
 * - false only when every entry was readable and none is in range.
 * `from` and `to` are parsed once, each entry once.
 */
export function isFixedByBump(
  ecosystem: string | null,
  fixedVersionText: string,
  from: string | null,
  to: string,
): boolean | null {
  if (from === null) return null;
  const entries = fixedVersionText.split(",", MAX_FIXED_VERSION_ENTRIES + 1);
  if (entries.length > MAX_FIXED_VERSION_ENTRIES) return null;
  return withScheme(ecosystem, (s) => fixedWith(s, entries, from, to));
}
