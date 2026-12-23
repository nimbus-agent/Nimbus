// `[posture.target.<id>]` (Phase 12 Wave 2): what `nimbus posture <id>` covers. Strict, unlike most sections: a bad entry
// THROWS and nothing is skipped, because a target that quietly covers less would show fewer risks than there are.

import { parseForgeRepoUrn } from "../security/findings/normalize.ts";
import { assertLayersReadable, layeredConfigText } from "./layered-config.ts";
import {
  hasUnterminatedString,
  isTableHeader,
  parseBool,
  parseString,
  parseStringArray,
  splitKeyValue,
  stripComment,
} from "./toml-primitives.ts";

export type PostureCriticality = "high" | "medium" | "low";

export type PostureTarget = {
  readonly id: string;
  /** Cloud account, subscription or project ids or names, as Wiz reports them. */
  readonly accounts: readonly string[];
  /** Wiz project ids or names. */
  readonly wizProjects: readonly string[];
  /** Repo URNs (`github:acme/infra`), lower-cased. */
  readonly repos: readonly string[];
  /** The cluster of the connected Kubernetes connector. */
  readonly cluster: boolean;
  readonly criticality: PostureCriticality | null;
};

type Draft = { -readonly [K in keyof PostureTarget]: PostureTarget[K] };

const PREFIX = "[posture.target.";
const CRITICALITIES: readonly PostureCriticality[] = ["high", "medium", "low"];
const SHOWN_MAX = 120;

/** A refused value, printed back with its control and format characters written out, never raw. */
function shown(text: string): string {
  return text
    .slice(0, SHOWN_MAX)
    .replace(
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
      (c) => String.raw`\u{${(c.codePointAt(0) ?? 0).toString(16)}}`,
    );
}

function strings(label: string, raw: string): string[] {
  try {
    return parseStringArray(raw);
  } catch {
    throw new TypeError(`${label} must be a one-line array of strings (got: ${shown(raw)})`);
  }
}

function repoUrn(label: string, raw: string): string {
  const urn = parseForgeRepoUrn(raw);
  if (urn === null) {
    throw new TypeError(
      `${label}: '${shown(raw)}' must be <github|gitlab|bitbucket>:<owner>/<repo>`,
    );
  }
  return urn;
}

function applyKey(t: Draft, key: string, raw: string): void {
  const label = `[posture.target.${shown(t.id)}] ${shown(key)}`;
  switch (key) {
    case "accounts":
      t.accounts = strings(label, raw);
      return;
    case "wiz_projects":
      t.wizProjects = strings(label, raw);
      return;
    case "repos":
      t.repos = [...new Set(strings(label, raw).map((r) => repoUrn(label, r)))];
      return;
    case "cluster": {
      const on = parseBool(raw);
      if (on === undefined) throw new TypeError(`${label} must be true or false`);
      t.cluster = on;
      return;
    }
    case "criticality": {
      const value = CRITICALITIES.find((c) => c === parseString(raw));
      if (value === undefined) throw new TypeError(`${label} must be "high", "medium" or "low"`);
      t.criticality = value;
      return;
    }
    default:
      throw new TypeError(
        `${label} is not a known key (accounts, wiz_projects, repos, cluster, criticality)`,
      );
  }
}

function openTarget(header: string, seen: ReadonlyMap<string, Draft>): Draft {
  const id = header.startsWith(PREFIX) ? parseString(header.slice(PREFIX.length, -1)) : "";
  if (id.trim() === "") {
    throw new TypeError(`${shown(header)} is not a [posture.target.<id>] table`);
  }
  if (seen.has(id)) throw new TypeError(`[posture.target.${shown(id)}] is declared twice`);
  return { id, accounts: [], wizProjects: [], repos: [], cluster: false, criticality: null };
}

/** Every declared target, in file order. Throws a `TypeError` that names the first bad entry. */
export function parsePostureTargets(source: string): PostureTarget[] {
  const targets = new Map<string, Draft>();
  let current: Draft | undefined;
  for (const line of source.split(/\r?\n/)) {
    const text = stripComment(line).trim();
    if (text === "") continue;
    if (/^\[\s*posture\b/.test(text)) {
      if (!isTableHeader(text)) throw new TypeError(`unclosed table header: ${shown(text)}`);
      current = openTarget(text, targets);
      targets.set(current.id, current);
      continue;
    }
    if (isTableHeader(text)) current = undefined;
    if (current === undefined) continue;
    const kv = hasUnterminatedString(line) ? undefined : splitKeyValue(text);
    if (kv === undefined) {
      throw new TypeError(`[posture.target.${shown(current.id)}]: cannot read: ${shown(text)}`);
    }
    applyKey(current, kv.key, kv.valRaw);
  }
  for (const t of targets.values()) {
    if (t.accounts.length + t.wizProjects.length + t.repos.length === 0 && !t.cluster) {
      throw new TypeError(
        `[posture.target.${shown(t.id)}] covers nothing: set accounts, wiz_projects, repos or cluster`,
      );
    }
  }
  return [...targets.values()];
}

/** `[posture.target.*]` over the layered snapshot, read fresh. Throws on an unreadable layer or a bad entry. */
export function loadPostureTargetsFromConfigDir(configDir: string): PostureTarget[] {
  assertLayersReadable(configDir);
  const raw = layeredConfigText(configDir);
  return raw === null ? [] : parsePostureTargets(raw);
}
