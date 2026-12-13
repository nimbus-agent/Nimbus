/** Pure normalization helpers for security findings (Phase 12). */

export type FindingSeverity = "critical" | "high" | "medium" | "low" | "info";
export type FindingStatus = "open" | "resolved" | "suppressed";
export type FindingKind = "vuln" | "code" | "secret" | "misconfig" | "license";
export type FindingSource = "snyk" | "semgrep" | "sonarqube" | "wiz" | "trivy" | "gitguardian";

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
  return table[key] ?? null;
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
    case "semgrep": {
      if (status === "fixed" || status === "removed") return "resolved";
      const triage = lower(raw.triage);
      if (status === "ignored" || triage === "ignored" || triage === "muted") return "suppressed";
      return "open";
    }
    case "sonarqube": {
      if (status === "false_positive" || status === "accepted") return "suppressed";
      if (status === "fixed") return "resolved";
      if (status === "resolved" || status === "closed") {
        return SONAR_SUPPRESSING.has(lower(raw.resolution)) ? "suppressed" : "resolved";
      }
      return "open";
    }
    case "wiz":
      if (status === "resolved") return "resolved";
      return status === "rejected" ? "suppressed" : "open";
    case "gitguardian":
      if (status === "resolved") return "resolved";
      return status === "ignored" ? "suppressed" : "open";
    case "trivy":
      return "open";
  }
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
  gradle: "maven",
  sbt: "maven",
};

export function normalizePackage(ecosystem: string | null, name: string | null): string | null {
  if (name === null || name.trim() === "") return null;
  const eco = ecosystem === null || ecosystem.trim() === "" ? null : ecosystem.trim().toLowerCase();
  const canonicalEco = eco === null ? "unknown" : (ECOSYSTEM_ALIASES[eco] ?? eco);
  let pkg = name.trim().toLowerCase();
  if (canonicalEco === "pypi") pkg = pkg.replaceAll(/[-_.]+/g, "-");
  return `${canonicalEco}:${pkg}`;
}

const HOST_PROVIDERS: Readonly<Record<string, string>> = {
  "github.com": "github",
  "gitlab.com": "gitlab",
  "bitbucket.org": "bitbucket",
};

function hostAndPath(url: string): { host: string; path: string } | null {
  const scp = /^[\w.-]+@([^:/]+):(.+)$/.exec(url);
  if (scp?.[1] !== undefined && scp[2] !== undefined) return { host: scp[1], path: scp[2] };
  try {
    const u = new URL(url);
    return { host: u.hostname, path: u.pathname };
  } catch {
    return null;
  }
}

export function repoUrnFromUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  // Maven SCM URLs wrap the real one: `scm:git:git@github.com:acme/pay.git`.
  const parts = hostAndPath(url.trim().replace(/^scm:[a-z]+:/i, ""));
  if (parts === null) return null;
  const provider = HOST_PROVIDERS[parts.host.toLowerCase()];
  if (provider === undefined) return null;
  const path = parts.path.replace(/^\/+/, "").replace(/\/+$/, "").toLowerCase();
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
  if (segments.length < 2 || segments.some((s) => s === "")) return null;
  return `${provider}:${segments.join("/")}`;
}

export function normalizeAdvisoryId(raw: string): string {
  return raw.trim().toUpperCase();
}
