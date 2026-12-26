import { parseDoraRepoUrn } from "../../metrics/dora-config.ts";
import { parseForgeRepoUrn } from "../../security/findings/normalize.ts";
import { assertLayersReadable, layeredConfigText } from "../layered-config.ts";
import {
  hasUnterminatedString,
  isTableHeader,
  parseBool,
  parseString,
  splitKeyValue,
  stripComment,
} from "../toml-primitives.ts";
import { forEachSectionEntry, loadTomlSection, loadTomlSectionFromConfig } from "./shared.ts";

export type NimbusAuditToml = {
  // 0 disables pruning (rows kept forever). > 0 = delete tool_call_log rows
  // older than N days on the daily retention job.
  toolCallLogRetentionDays: number;
};

export const DEFAULT_NIMBUS_AUDIT_TOML: NimbusAuditToml = {
  toolCallLogRetentionDays: 90,
};

function parseToolCallLogRetentionDays(valRaw: string): number {
  const n = Number(valRaw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new TypeError(`[audit].tool_call_log_retention_days must be an integer (got: ${valRaw})`);
  }
  if (n < 0 || n > 36_500) {
    throw new Error(`[audit].tool_call_log_retention_days must be in [0, 36500] (got: ${n})`);
  }
  return n;
}

function parseNimbusTomlAuditSection(source: string): Partial<NimbusAuditToml> {
  const out: Partial<NimbusAuditToml> = {};
  forEachSectionEntry(source, "[audit]", (key, valRaw) => {
    if (key === "tool_call_log_retention_days") {
      out.toolCallLogRetentionDays = parseToolCallLogRetentionDays(valRaw);
    }
  });
  return out;
}

export function parseNimbusAuditToml(
  raw: string,
  defaults: NimbusAuditToml = DEFAULT_NIMBUS_AUDIT_TOML,
): NimbusAuditToml {
  return { ...defaults, ...parseNimbusTomlAuditSection(raw) };
}

export function loadNimbusAuditFromPath(tomlPath: string): NimbusAuditToml {
  return loadTomlSection(tomlPath, DEFAULT_NIMBUS_AUDIT_TOML, parseNimbusAuditToml);
}

export function loadNimbusAuditFromConfigDir(configDir: string): NimbusAuditToml {
  return loadTomlSectionFromConfig(
    configDir,
    "audit",
    DEFAULT_NIMBUS_AUDIT_TOML,
    parseNimbusAuditToml,
  );
}

export type NimbusSecurityToml = {
  extendedPatterns: boolean;
  allowlistFingerprints: string[];
  /** `"<source>:<id>"` -> normalized repo URN (`github:owner/repo`), from `[security.project_repos]`. */
  securityProjectRepos: Readonly<Record<string, string>>;
};

export const DEFAULT_NIMBUS_SECURITY_TOML: NimbusSecurityToml = {
  extendedPatterns: false,
  allowlistFingerprints: [],
  securityProjectRepos: {},
};

const REPO_FORGES: ReadonlySet<string> = new Set(["github", "gitlab", "bitbucket"]);

/** A refused value printed back to the terminal: control and format characters shown as \\u{XXXX}, never raw. */
function shown(text: string): string {
  return text.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (c) => String.raw`\u{${(c.codePointAt(0) ?? 0).toString(16)}}`,
  );
}

function normalizeProjectRepoUrn(key: string, value: string): string {
  let parsed: ReturnType<typeof parseDoraRepoUrn>;
  try {
    parsed = parseDoraRepoUrn(value);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    throw new TypeError(`[security.project_repos] "${shown(key)}": ${shown(why)}`);
  }
  if (!REPO_FORGES.has(parsed.provider)) {
    throw new TypeError(
      `[security.project_repos] "${shown(key)}": '${shown(value)}' is not a repo forge (github, gitlab or bitbucket)`,
    );
  }
  // Findings carry the repo URN `repoUrnFromUrl` builds: no `.git` suffix, no trailing slash, no empty segment.
  const urn = parseForgeRepoUrn(value);
  if (urn === null) {
    throw new TypeError(
      `[security.project_repos] "${shown(key)}": '${shown(value)}' must be <forge>:<owner>/<repo>: an owner and a repo, with no .git suffix, trailing slash, empty segment, whitespace, or control or invisible format characters`,
    );
  }
  return urn;
}

/**
 * A bad entry is reported on stderr (the channel the loader's other per-entry config problems use)
 * and skipped. It must not throw: `loadTomlSection`'s catch would revert the whole `[security]`
 * section (allowlist, extended_patterns) to defaults.
 */
function parseSecurityProjectRepos(source: string): Record<string, string> {
  const out: Record<string, string> = {};
  forEachSectionEntry(source, "[security.project_repos]", (keyRaw, valRaw) => {
    // forEachSectionEntry does not unquote keys.
    const key = parseString(keyRaw);
    try {
      out[key] = normalizeProjectRepoUrn(key, parseString(valRaw));
    } catch (e) {
      process.stderr.write(
        `nimbus: ${e instanceof Error ? e.message : String(e)}; entry ignored.\n`,
      );
    }
  });
  return out;
}

function parseNimbusTomlSecuritySection(source: string): Partial<NimbusSecurityToml> {
  const out: Partial<NimbusSecurityToml> = {};
  forEachSectionEntry(source, "[security]", (key, valRaw) => {
    if (key === "extended_patterns") {
      const b = parseBool(valRaw);
      if (b !== undefined) out.extendedPatterns = b;
    }
  });
  const fps = parseAllowlistFingerprints(source);
  if (fps.length > 0) out.allowlistFingerprints = fps;
  const repos = parseSecurityProjectRepos(source);
  if (Object.keys(repos).length > 0) out.securityProjectRepos = repos;
  return out;
}

// [[security.allowlist]] is an array-of-tables; collect each entry's fingerprint.
function parseAllowlistFingerprints(source: string): string[] {
  const fps: string[] = [];
  let inAllow = false;
  for (const line of source.split(/\r?\n/)) {
    const t = stripComment(line).trim();
    // A line whose quoted value never closes is malformed. Skipping beats
    // acting on the mangled value the old parser produced (a leading `"` plus
    // a truncated fragment) — no value is better than a wrong one.
    if (hasUnterminatedString(line)) continue;
    if (t === "") continue;
    if (isTableHeader(t)) {
      inAllow = t === "[[security.allowlist]]";
      continue;
    }
    if (!inAllow) continue;
    const kv = splitKeyValue(t);
    if (kv?.key === "fingerprint") {
      const v = parseString(kv.valRaw);
      if (v.length > 0) fps.push(v);
    }
  }
  return fps;
}

export function parseNimbusSecurityToml(
  raw: string,
  defaults: NimbusSecurityToml = DEFAULT_NIMBUS_SECURITY_TOML,
): NimbusSecurityToml {
  return { ...defaults, ...parseNimbusTomlSecuritySection(raw) };
}

export function loadNimbusSecurityFromPath(tomlPath: string): NimbusSecurityToml {
  return loadTomlSection(tomlPath, DEFAULT_NIMBUS_SECURITY_TOML, parseNimbusSecurityToml);
}

/** `[security.project_repos]` for a caller that must not take what it could not read for an empty table: it throws. */
export function readSecurityProjectRepos(configDir: string): Readonly<Record<string, string>> {
  assertLayersReadable(configDir);
  const text = layeredConfigText(configDir);
  return text === null ? {} : parseNimbusSecurityToml(text).securityProjectRepos;
}

export function loadNimbusSecurityFromConfigDir(configDir: string): NimbusSecurityToml {
  return loadTomlSectionFromConfig(
    configDir,
    "security",
    DEFAULT_NIMBUS_SECURITY_TOML,
    parseNimbusSecurityToml,
  );
}

export type NimbusUserToml = {
  mePersonId?: string;
};

export const DEFAULT_NIMBUS_USER_TOML: NimbusUserToml = {};

function parseNimbusTomlUserSection(source: string): Partial<NimbusUserToml> {
  const out: Partial<NimbusUserToml> = {};
  let legacy: string | undefined;
  forEachSectionEntry(source, "[user]", (key, valRaw) => {
    if (key === "me_person_id") {
      const v = parseString(valRaw);
      if (v.length > 0) out.mePersonId = v;
    } else if (key === "mePersonId") {
      // The identity refusals once advised this spelling, which was never read; a file that
      // followed that advice is honoured. `me_person_id` wins when both are present.
      const v = parseString(valRaw);
      if (v.length > 0) legacy = v;
    }
  });
  if (out.mePersonId === undefined && legacy !== undefined) out.mePersonId = legacy;
  return out;
}

export function parseNimbusUserToml(
  raw: string,
  defaults: NimbusUserToml = DEFAULT_NIMBUS_USER_TOML,
): NimbusUserToml {
  return { ...defaults, ...parseNimbusTomlUserSection(raw) };
}

export function loadNimbusUserFromPath(tomlPath: string): NimbusUserToml {
  return loadTomlSection(tomlPath, DEFAULT_NIMBUS_USER_TOML, parseNimbusUserToml);
}

export function loadNimbusUserFromConfigDir(configDir: string): NimbusUserToml {
  return loadTomlSectionFromConfig(
    configDir,
    "user",
    DEFAULT_NIMBUS_USER_TOML,
    parseNimbusUserToml,
  );
}
