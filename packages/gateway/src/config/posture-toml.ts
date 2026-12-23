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
  let values: string[];
  try {
    values = parseStringArray(raw);
  } catch {
    throw new TypeError(`${label} must be a one-line array of strings (got: ${shown(raw)})`);
  }
  // This parser reads double quotes only: 'x' would keep its quotes and match nothing.
  if (values.some((v) => v.startsWith("'"))) {
    throw new TypeError(`${label}: write each value in double quotes (got: ${shown(raw)})`);
  }
  return values;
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
  if (id.trim() === "" || id.startsWith("'")) {
    throw new TypeError(`${shown(header)} is not a [posture.target.<id>] table`);
  }
  if (seen.has(id)) throw new TypeError(`[posture.target.${shown(id)}] is declared twice`);
  return { id, accounts: [], wizProjects: [], repos: [], cluster: false, criticality: null };
}

/** The target a table header starts: undefined for a table that is not a posture one. */
function targetAt(header: string, targets: Map<string, Draft>): Draft | undefined {
  if (!/^\[\[?\s*posture\b/.test(header)) return undefined;
  if (!isTableHeader(header)) throw new TypeError(`unclosed table header: ${shown(header)}`);
  const target = openTarget(header, targets);
  targets.set(target.id, target);
  return target;
}

function applyLine(target: Draft, keys: Set<string>, line: string, text: string): void {
  const kv = hasUnterminatedString(line) ? undefined : splitKeyValue(text);
  if (kv === undefined) {
    throw new TypeError(`[posture.target.${shown(target.id)}]: cannot read: ${shown(text)}`);
  }
  if (keys.has(kv.key)) {
    throw new TypeError(`[posture.target.${shown(target.id)}] ${shown(kv.key)} is set twice`);
  }
  keys.add(kv.key);
  applyKey(target, kv.key, kv.valRaw);
}

function assertCoversSomething(t: Draft): void {
  if (t.accounts.length + t.wizProjects.length + t.repos.length === 0 && !t.cluster) {
    throw new TypeError(
      `[posture.target.${shown(t.id)}] covers nothing: set accounts, wiz_projects, repos or cluster`,
    );
  }
}

/** Every declared target, in file order. Throws a `TypeError` that names the first bad entry. */
export function parsePostureTargets(source: string): PostureTarget[] {
  const targets = new Map<string, Draft>();
  let current: Draft | undefined;
  let keys = new Set<string>();
  for (const line of source.split(/\r?\n/)) {
    const text = stripComment(line).trim();
    if (text === "") continue;
    const opened = targetAt(text, targets);
    if (opened !== undefined || isTableHeader(text)) {
      current = opened;
      keys = new Set();
    } else if (current !== undefined) applyLine(current, keys, line, text);
  }
  for (const t of targets.values()) assertCoversSomething(t);
  return [...targets.values()];
}

/** `[posture.target.*]` over the layered snapshot, read fresh. Throws on an unreadable layer or a bad entry. */
export function loadPostureTargetsFromConfigDir(configDir: string): PostureTarget[] {
  assertLayersReadable(configDir);
  const raw = layeredConfigText(configDir);
  return raw === null ? [] : parsePostureTargets(raw);
}
