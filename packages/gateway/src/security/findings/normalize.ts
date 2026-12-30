/** Pure normalization helpers for security findings (Phase 12). */

import { codeUnitCompare } from "../../util/code-unit-compare.ts";

export type FindingSeverity = "critical" | "high" | "medium" | "low" | "info";
export type FindingStatus = "open" | "resolved" | "suppressed";
export type FindingKind = "vuln" | "code" | "secret" | "misconfig" | "license";
export type FindingSource =
  | "snyk"
  | "semgrep"
  | "sonarqube"
  | "wiz"
  | "trivy"
  | "gitguardian"
  | "github_security"
  | "securityhub";

const GENERIC_SEVERITY: Readonly<Record<string, FindingSeverity>> = {
  critical: "critical",
  high: "high",
  medium: "medium",
  moderate: "medium",
  low: "low",
  info: "info",
  informational: "info",
};

const SONAR_SEVERITY: Readonly<Record<string, FindingSeverity>> = {
  blocker: "critical",
  critical: "high",
  major: "medium",
  minor: "low",
  info: "info",
};

export function normalizeSeverity(source: FindingSource, raw: unknown): FindingSeverity | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase();
  const table = source === "sonarqube" ? SONAR_SEVERITY : GENERIC_SEVERITY;
  return ownValue(table, key) ?? null;
}

// A lookup that ignores inherited keys: `constructor` or `__proto__` must miss, not return Object members.
function ownValue<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function lower(v: unknown): string {
  return typeof v === "string" ? v.trim().toLowerCase() : "";
}

const SONAR_SUPPRESSING = new Set(["false-positive", "false_positive", "wontfix", "accepted"]);

export function normalizeStatus(
  source: FindingSource,
  raw: { status?: unknown; triage?: unknown; resolution?: unknown; ignored?: unknown },
): FindingStatus {
  const status = lower(raw.status);
  switch (source) {
    case "snyk":
      return raw.ignored === true ? "suppressed" : "open";
    case "semgrep":
      return semgrepStatus(status, lower(raw.triage));
    case "sonarqube":
      return sonarStatus(status, lower(raw.resolution));
    case "wiz":
      return resolvedOrSuppressed(status, "rejected");
    case "gitguardian":
      return resolvedOrSuppressed(status, "ignored");
    case "trivy":
    // What is closed is not in the index.
    case "securityhub":
      return "open";
    case "github_security":
      return githubStatus(status, lower(raw.resolution));
  }
}

const SEMGREP_SUPPRESSING: ReadonlySet<string> = new Set([
  "ignored",
  "provisionally_ignored",
  "muted",
]);

/** `reviewing` and `fixing` (and `reopened`) are still open: the finding is in the code until fixed. */
function semgrepStatus(status: string, triage: string): FindingStatus {
  if (status === "fixed" || status === "removed") return "resolved";
  if (SEMGREP_SUPPRESSING.has(status) || SEMGREP_SUPPRESSING.has(triage)) return "suppressed";
  return "open";
}

function sonarStatus(status: string, resolution: string): FindingStatus {
  if (status === "false_positive" || status === "accepted") return "suppressed";
  if (status === "fixed") return "resolved";
  if (status === "resolved" || status === "closed") {
    return SONAR_SUPPRESSING.has(resolution) ? "suppressed" : "resolved";
  }
  return "open";
}

/**
 * GitHub's alerts. `fixed` is a repaired one; `dismissed` and `auto_dismissed` were put aside. A leaked secret is
 * `resolved` for either reason, and only its resolution tells the two apart: revoked, or closed without one.
 */
function githubStatus(status: string, resolution: string): FindingStatus {
  if (status === "fixed") return "resolved";
  if (status === "dismissed" || status === "auto_dismissed") return "suppressed";
  if (status !== "resolved") return "open";
  return resolution === "" || resolution === "revoked" ? "resolved" : "suppressed";
}

// Wiz and GitGuardian: `resolved` resolves, one source-specific status suppresses, anything else is open.
function resolvedOrSuppressed(status: string, suppressing: string): FindingStatus {
  if (status === "resolved") return "resolved";
  return status === suppressing ? "suppressed" : "open";
}

const ECOSYSTEM_ALIASES: Readonly<Record<string, string>> = {
  pip: "pypi",
  pypi: "pypi",
  npm: "npm",
  yarn: "npm",
  pnpm: "npm",
  rubygems: "gem",
  bundler: "gem",
  golang: "go",
  gomod: "go",
  gomodules: "go",
  golangdep: "go",
  poetry: "pypi",
  pipenv: "pypi",
  rust: "cargo",
  erlang: "hex",
  gradle: "maven",
  sbt: "maven",
};

export function normalizePackage(ecosystem: string | null, name: string | null): string | null {
  if (name === null || name.trim() === "") return null;
  const eco = ecosystem === null || ecosystem.trim() === "" ? null : ecosystem.trim().toLowerCase();
  const canonicalEco = eco === null ? "unknown" : (ownValue(ECOSYSTEM_ALIASES, eco) ?? eco);
  // Go module paths are case-sensitive (`example.com/M` and `example.com/m` are different modules).
  let pkg = canonicalEco === "go" ? name.trim() : name.trim().toLowerCase();
  if (canonicalEco === "pypi") pkg = pkg.replaceAll(/[-_.]+/g, "-");
  return `${canonicalEco}:${pkg}`;
}

const HOST_PROVIDERS: Readonly<Record<string, string>> = {
  "github.com": "github",
  "gitlab.com": "gitlab",
  "bitbucket.org": "bitbucket",
};

const SCP_USER = /^[\w.-]+$/;

// The scp-like form `user@host:path`, split by index rather than one backtracking regex.
function scpHostAndPath(url: string): { host: string; path: string } | null {
  const at = url.indexOf("@");
  if (at <= 0 || !SCP_USER.test(url.slice(0, at))) return null;
  const colon = url.indexOf(":", at + 1);
  if (colon < 0) return null;
  const host = url.slice(at + 1, colon);
  const path = url.slice(colon + 1);
  if (host === "" || host.includes("/") || path === "") return null;
  return { host, path };
}

function hostAndPath(url: string): { host: string; path: string } | null {
  const scp = scpHostAndPath(url);
  if (scp !== null) return scp;
  try {
    const u = new URL(url);
    return { host: u.hostname, path: u.pathname };
  } catch {
    return null;
  }
}

function trimSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "/") start += 1;
  while (end > start && value[end - 1] === "/") end -= 1;
  return value.slice(start, end);
}

export function repoUrnFromUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  // Maven SCM URLs wrap the real one: `scm:git:git@github.com:acme/pay.git`.
  const parts = hostAndPath(url.trim().replace(/^scm:[a-z]+:/i, ""));
  if (parts === null) return null;
  const provider = ownValue(HOST_PROVIDERS, parts.host.toLowerCase());
  if (provider === undefined) return null;
  const path = trimSlashes(parts.path).toLowerCase();
  let segments = path.split("/");
  // GitLab allows subgroups and ends the project path at its `/-/` separator; GitHub and Bitbucket are
  // always owner/repo.
  if (provider === "gitlab") {
    const dash = segments.indexOf("-");
    if (dash >= 0) segments = segments.slice(0, dash);
  } else {
    segments = segments.slice(0, 2);
  }
  const last = segments.length - 1;
  if (last >= 0 && segments[last]?.endsWith(".git")) {
    segments[last] = segments[last].slice(0, -4);
  }
  if (segments.length < 2 || segments.includes("")) return null;
  return `${provider}:${segments.join("/")}`;
}

export function normalizeAdvisoryId(raw: string): string {
  return raw.trim().toUpperCase();
}

const REPO_FORGES: ReadonlySet<string> = new Set(["github", "gitlab", "bitbucket"]);

// The class `stripLineStructureChars` removes: controls, format (bidi, zero-width) and line/paragraph separators.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * Validates a caller-supplied `<forge>:<owner>/<repo>` and returns it lower-cased, or null. The forge is
 * `github`, `gitlab` or `bitbucket` (any case); the path is exactly owner/repo on GitHub and Bitbucket, and
 * on GitLab has at least two segments and no `-` segment; no empty segment, no
 * `.git` suffix, no trailing slash and no control, format (bidi, zero-width) or separator character and no whitespace. The shape `repoUrnFromUrl` builds for findings.
 */
export function parseForgeRepoUrn(raw: string): string | null {
  if (INVISIBLE.test(raw) || /\s/.test(raw)) return null;
  const colon = raw.indexOf(":");
  if (colon <= 0) return null;
  const provider = raw.slice(0, colon).toLowerCase();
  if (!REPO_FORGES.has(provider)) return null;
  const id = raw.slice(colon + 1).toLowerCase();
  const segments = id.split("/");
  if (segments.length < 2 || segments.includes("") || id.endsWith(".git")) return null;
  // Only shapes `repoUrnFromUrl` can build, or a finding could never match: GitHub and Bitbucket are
  // exactly owner/repo, and a GitLab project path ends before its `/-/` separator.
  if (provider !== "gitlab" && segments.length !== 2) return null;
  if (provider === "gitlab" && segments.includes("-")) return null;
  return `${provider}:${id}`;
}

/**
 * The valid forge repo URNs among `raw`, lower-cased, deduplicated and in code-unit order. An entry
 * `parseForgeRepoUrn` rejects (a `jenkins:`/`circleci:` binding, a malformed URN) is dropped. The one
 * repo-resolution rule the security brief and the excellence security lane share.
 */
export function forgeRepoUrns(raw: readonly string[]): string[] {
  return [...new Set(raw.flatMap((r) => parseForgeRepoUrn(r) ?? []))].sort(codeUnitCompare);
}
