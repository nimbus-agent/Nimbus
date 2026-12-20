/**
 * The index reads of `nimbus deps update` (Phase 12 slice 7, U6/U7): open and merged dependency-bot PRs, `code_import`
 * and `dependency` items under local roots, file owners, finding groups, revert candidates, incident records and CI
 * runs. The section builders take them through {@link DepsReaders}, so they are testable over fakes; this module is the
 * real-SQLite implementation. Every JSON read guards `json_valid(metadata)` (json_extract raises on bad JSON).
 *
 * Strings come back raw, length-capped ({@link DEPS_TEXT_CAPS}); the renderer hardens them.
 */

import type { Database } from "bun:sqlite";
import { loadNimbusSecurityFromConfigDir } from "../../config/nimbus-toml.ts";
import { graphRootsForRepo } from "../../debt/debt-evidence.ts";
import { listRecords } from "../../incident/incident-store.ts";
import { findFileEntity, ownersOf } from "../../ownership/ownership-store.ts";
import { type FindingGroup, listFindingGroups } from "../../security/findings/finding-query.ts";
import { buildServiceViews, type ServiceView } from "../../servicecatalog/service-view.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import {
  DEPS_INCIDENTS_PER_SERVICE,
  DEPS_MATCH_TITLE_MAX,
  DEPS_TEXT_CAPS,
  type DepsBump,
  type DepsPrRow,
} from "./deps-types.ts";

/** Bot PR rows read per brief (open, then merged); past it the brief says the oldest were not read. */
export const DEPS_PR_SCAN_CAP = 2000;
/** Each capped read below reads one row more than its cap, so an overflow is detected, never silent. */
export const DEPS_CODE_IMPORT_SCAN_CAP = 10_000;
export const DEPS_DECLARED_SCAN_CAP = 50;
export const DEPS_REVERT_SCAN_CAP = 500;
export const DEPS_CI_SCAN_CAP = 200;
const CHUNK = 400;

export interface DepsCodeImport {
  readonly repoRoot: string;
  readonly file: string;
  readonly modules: readonly string[];
}

export interface DepsCiRun {
  readonly workflow: string;
  /** `success|failure|cancelled|running|unknown` as the CI connector wrote it. */
  readonly conclusion: string;
  readonly modifiedAt: number;
}

export interface DepsIncidentRow {
  readonly service: string;
  readonly title: string;
  readonly openedAtMs: number | null;
}

/** A capped read: at most the cap's rows, and whether more matched (the data is then partial). */
export interface DepsCapped<T> {
  readonly rows: readonly T[];
  readonly truncated: boolean;
}

export type DepsPrScan = DepsCapped<DepsPrRow>;

export interface DepsRevertCandidate {
  readonly number: number;
  /** Capped at {@link DEPS_MATCH_TITLE_MAX} + 32 (room for `Revert "…" (#N)`). */
  readonly title: string;
}

/** Every read the sections make. Injected, so a test can fake one. */
export interface DepsReaders {
  /** Open bot PRs, `modified_at DESC, id ASC`. */
  readonly openBotPrs: () => DepsPrScan;
  /** Merged bot PRs, newest merge first (no merge time last). */
  readonly mergedBotPrs: () => DepsPrScan;
  readonly serviceViews: () => readonly ServiceView[];
  /** Local roots linked to `owner/name` through the ownership graph. */
  readonly rootsForRepo: (repo: string) => readonly string[];
  /** `code_import` items under the given roots, or under every root when `roots` is null. */
  readonly codeImports: (roots: readonly string[] | null) => DepsCapped<DepsCodeImport>;
  /** Manifest paths (`package.json`) under the roots that declare the npm package. */
  readonly declaredIn: (roots: readonly string[], packageName: string) => DepsCapped<string>;
  readonly fileOwner: (repoRoot: string, relPath: string) => string | null;
  readonly findingGroups: () => readonly FindingGroup[];
  /** Indexed PRs on the repo whose title starts `Revert "` (exact matching is the caller's). */
  readonly revertCandidates: (repo: string) => DepsCapped<DepsRevertCandidate>;
  /** Newest first, at most {@link DEPS_INCIDENTS_PER_SERVICE} + 1 (one more tells "more than 500"). */
  readonly incidentRecords: (service: string) => readonly DepsIncidentRow[];
  /** Whether the service has an incident record with no open time (one the cap may have cut included). */
  readonly undatedIncident: (service: string) => boolean;
  readonly hasAnyIncidentRecord: () => boolean;
  /** Newest first. */
  readonly ciRunsByHeadSha: (repo: string, headSha: string) => DepsCapped<DepsCiRun>;
  readonly ciRunsByBranch: (repo: string, branch: string) => DepsCapped<DepsCiRun>;
}

const cap = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);
/** A version capped like the bot parser does: an over-long one ends in `…`, which no comparator reads. */
const capVersion = (s: string): string =>
  s.length > DEPS_TEXT_CAPS.version ? `${s.slice(0, DEPS_TEXT_CAPS.version - 1)}…` : s;
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const posInt = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;

function parseObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** One `dependency_bumps` entry, or null when it is not a readable bump. */
function readBump(v: unknown): DepsBump | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const b = v as Record<string, unknown>;
  const pkg = str(b["package"]);
  const to = str(b["to"]);
  const from = str(b["from"]);
  if (pkg === null || to === null) return null;
  const optional = (k: string, n: number): string | null => {
    const s = str(b[k]);
    return s === null ? null : cap(s, n);
  };
  return {
    bot: cap(str(b["bot"]) ?? "unknown", 32),
    ecosystem: optional("ecosystem", 32),
    package: cap(pkg, DEPS_TEXT_CAPS.package),
    from: from === null ? null : capVersion(from),
    to: capVersion(to),
    manifestPath: optional("manifest_path", DEPS_TEXT_CAPS.path),
    sourceRepoUrl: optional("source_repo_url", DEPS_TEXT_CAPS.path),
  };
}

type PrDbRow = {
  id: string;
  title: string;
  url: string | null;
  modified_at: number;
  metadata: string;
};

function toPrRow(r: PrDbRow): DepsPrRow {
  const meta = parseObject(r.metadata) ?? {};
  // lane-census: scope=pr service=github
  const rawBumps = meta["dependency_bumps"];
  let bumps: DepsBump[] | null = null;
  let unreadable = 0;
  if (Array.isArray(rawBumps)) {
    bumps = [];
    for (const v of rawBumps) {
      const b = readBump(v);
      if (b === null) unreadable += 1;
      else bumps.push(b);
    }
  }
  return {
    itemId: r.id,
    // lane-census: scope=pr service=github
    repo: cap(str(meta["repo"]) ?? "", DEPS_TEXT_CAPS.path),
    // lane-census: scope=pr service=github
    number: posInt(meta["number"]) ?? 0,
    title: cap(r.title, DEPS_TEXT_CAPS.title),
    matchTitle: r.title.length > DEPS_MATCH_TITLE_MAX ? null : r.title,
    url: r.url,
    modifiedAt: r.modified_at,
    // lane-census: scope=pr service=github
    bot: str(meta["bot_pr"]),
    // lane-census: scope=pr service=github
    kind: meta["bot_pr_kind"] === "maintenance" ? "maintenance" : null,
    // lane-census: scope=pr service=github
    branch: str(meta["branch"]),
    // lane-census: scope=pr service=github
    headSha: str(meta["head_sha"]),
    // lane-census: scope=pr service=github
    mergedAt: posInt(meta["merged_at"]),
    bumps,
    unreadableBumps: unreadable,
  };
}

/** Keep at most `max` rows of a read that asked for `max + 1`. */
function capped<T>(rows: readonly T[], max: number): DepsCapped<T> {
  return { rows: rows.slice(0, max), truncated: rows.length > max };
}

function scan(db: Database, sql: string): DepsPrScan {
  const read = capped(db.query(sql).all(DEPS_PR_SCAN_CAP + 1) as PrDbRow[], DEPS_PR_SCAN_CAP);
  return { rows: read.rows.map(toPrRow), truncated: read.truncated };
}

// lane-census: scope=pr service=github
const OPEN_BOT_PRS_SQL = `SELECT id, title, url, modified_at, metadata FROM item
  WHERE service = 'github' AND type = 'pr' AND json_valid(metadata)
    AND json_extract(metadata, '$.bot_pr') IS NOT NULL AND json_extract(metadata, '$.state') = 'open'
  ORDER BY modified_at DESC, id ASC LIMIT ?`;

// lane-census: scope=pr service=github
const MERGED_BOT_PRS_SQL = `SELECT id, title, url, modified_at, metadata FROM item
  WHERE service = 'github' AND type = 'pr' AND json_valid(metadata)
    AND json_extract(metadata, '$.bot_pr') IS NOT NULL AND json_extract(metadata, '$.state') = 'merged'
  ORDER BY json_extract(metadata, '$.merged_at') IS NULL, json_extract(metadata, '$.merged_at') DESC, id ASC
  LIMIT ?`;

/**
 * Trimmed of ASCII whitespace (space, tab, LF, VT, FF, CR: the ASCII part of what JS `trim()` strips; SQLite's
 * one-argument `TRIM` strips spaces only), separators pip folds (`-`, `_`, `.`) dropped and the case folded: a superset
 * key of every ecosystem's match. SQLite's `LOWER` folds ASCII only, and non-ASCII whitespace is not trimmed, so such a
 * name must match exactly here (the code match then decides).
 */
const ASCII_WHITESPACE_SQL = "' ' || char(9) || char(10) || char(11) || char(12) || char(13)";
const LOOSE_PACKAGE_SQL = (expr: string): string =>
  `REPLACE(REPLACE(REPLACE(LOWER(TRIM(${expr}, ${ASCII_WHITESPACE_SQL})), '-', ''), '_', ''), '.', '')`;

/** Reads a bump element's key only when the element is an object, so no `json_*` call ever sees a bare text element. */
const BUMP_KEY_SQL = (fn: "json_type" | "json_extract"): string =>
  `CASE WHEN b.type = 'object' THEN ${fn}(b.value, '$.package') END`;

// lane-census: scope=pr service=github
const MERGED_BOT_PRS_FOR_PACKAGE_SQL = `SELECT id, title, url, modified_at, metadata FROM item
  WHERE service = 'github' AND type = 'pr' AND json_valid(metadata)
    AND json_extract(metadata, '$.bot_pr') IS NOT NULL AND json_extract(metadata, '$.state') = 'merged'
    AND json_type(metadata, '$.dependency_bumps') = 'array'
    AND EXISTS (SELECT 1 FROM json_each(metadata, '$.dependency_bumps') b
      WHERE ${BUMP_KEY_SQL("json_type")} = 'text'
        AND ${LOOSE_PACKAGE_SQL(BUMP_KEY_SQL("json_extract"))} = ${LOOSE_PACKAGE_SQL("?")})
  ORDER BY json_extract(metadata, '$.merged_at') IS NULL, json_extract(metadata, '$.merged_at') DESC, id ASC
  LIMIT ?`;

/**
 * Merged bot PRs with a bump whose package loosely matches `pkg` (case folded, `-_.` dropped), newest merge first,
 * capped at {@link DEPS_PR_SCAN_CAP}. A superset of every ecosystem's match: the caller applies the exact one
 * (`bumpMatchesPkg`). Unlike {@link DepsReaders.mergedBotPrs}, newer bot PRs of other packages never crowd it out.
 */
export function mergedBotPrsForPackage(db: Database, pkg: string): DepsPrScan {
  const rows = db
    .query(MERGED_BOT_PRS_FOR_PACKAGE_SQL)
    .all(pkg.trim(), DEPS_PR_SCAN_CAP + 1) as PrDbRow[];
  const read = capped(rows, DEPS_PR_SCAN_CAP);
  return { rows: read.rows.map(toPrRow), truncated: read.truncated };
}

/**
 * Run a query per chunk of `items`, stopping once `max + 1` rows are in hand: each chunk asks only for what is
 * still needed, so the total read is bounded and an overflow is still detected.
 */
function chunkedCapped<T>(
  items: readonly string[],
  max: number,
  run: (chunk: readonly string[], limit: number) => T[],
): DepsCapped<T> {
  const out: T[] = [];
  for (let i = 0; i < items.length && out.length <= max; i += CHUNK) {
    out.push(...run(items.slice(i, i + CHUNK), max + 1 - out.length));
  }
  return capped(out, max);
}

function toImport(row: { readonly metadata: string }): DepsCodeImport | null {
  const meta = parseObject(row.metadata);
  if (meta === null) return null;
  // lane-census: scope=code_import service=filesystem
  const root = str(meta["repoRoot"]);
  // lane-census: scope=code_import service=filesystem
  const file = str(meta["file"]);
  // lane-census: scope=code_import service=filesystem
  const modules = meta["modules"];
  if (root === null || file === null || !Array.isArray(modules)) return null;
  return {
    repoRoot: root,
    // Kept whole: the owner lookup matches `file:<root>:<path>` exactly. The renderer caps it for display.
    file,
    modules: modules.filter((m): m is string => typeof m === "string"),
  };
}

const CODE_IMPORT_SQL = `SELECT metadata FROM item WHERE service = 'filesystem' AND type = 'code_import' AND json_valid(metadata)`;

function codeImports(
  db: Database,
  roots: readonly string[] | null,
  max: number,
): DepsCapped<DepsCodeImport> {
  // An unreadable row still counts toward the limit, so the overflow test is on rows read, not rows kept.
  const read = (sql: string, params: readonly (string | number)[]): (DepsCodeImport | null)[] =>
    (db.query(sql).all(...params) as { metadata: string }[]).map(toImport);
  const raw =
    roots === null
      ? capped(read(`${CODE_IMPORT_SQL} ORDER BY id LIMIT ?`, [max + 1]), max)
      : chunkedCapped(roots, max, (c, limit) =>
          read(
            `${CODE_IMPORT_SQL} AND json_extract(metadata, '$.repoRoot') IN (${c.map(() => "?").join(",")}) ORDER BY id LIMIT ?`,
            [...c, limit],
          ),
        );
  return { rows: raw.rows.flatMap((r) => r ?? []), truncated: raw.truncated };
}

// lane-census: scope=dependency service=filesystem
function declaredIn(
  db: Database,
  roots: readonly string[],
  packageName: string,
): DepsCapped<string> {
  const read = chunkedCapped(
    roots,
    DEPS_DECLARED_SCAN_CAP,
    (c, limit) =>
      db
        .query(
          `SELECT json_extract(metadata, '$.manifestPath') AS manifest FROM item
          WHERE service = 'filesystem' AND type = 'dependency' AND json_valid(metadata)
            AND json_extract(metadata, '$.packageName') = ?
            AND json_extract(metadata, '$.repoRoot') IN (${c.map(() => "?").join(",")})
          ORDER BY id LIMIT ?`,
        )
        .all(packageName, ...c, limit) as { manifest: unknown }[],
  );
  const paths = read.rows.flatMap((r) =>
    typeof r.manifest === "string" ? [cap(r.manifest, DEPS_TEXT_CAPS.path)] : [],
  );
  return { rows: [...new Set(paths)].sort(codeUnitCompare), truncated: read.truncated };
}

// lane-census: scope=pr service=github
function revertCandidates(db: Database, repo: string): DepsCapped<DepsRevertCandidate> {
  const rows = db
    .query(
      `SELECT title, json_extract(metadata, '$.number') AS number FROM item
        WHERE service = 'github' AND type = 'pr' AND json_valid(metadata)
          AND LOWER(json_extract(metadata, '$.repo')) = LOWER(?) AND title LIKE 'Revert "%'
        ORDER BY id LIMIT ?`,
    )
    .all(repo, DEPS_REVERT_SCAN_CAP + 1) as { title: string; number: unknown }[];
  const read = capped(rows, DEPS_REVERT_SCAN_CAP);
  return {
    rows: read.rows.map((r) => ({
      number: posInt(r.number) ?? 0,
      title: cap(r.title, DEPS_MATCH_TITLE_MAX + 32),
    })),
    truncated: read.truncated,
  };
}

// lane-census: scope=ci_run service=github_actions
const CI_BY_HEAD_SHA_SQL = `SELECT modified_at, json_extract(metadata, '$.workflow_name') AS workflow,
    json_extract(metadata, '$.conclusion') AS conclusion FROM item
  WHERE service = 'github_actions' AND type = 'ci_run' AND json_valid(metadata)
    AND LOWER(json_extract(metadata, '$.repo')) = LOWER(?) AND json_extract(metadata, '$.head_sha') = ?
  ORDER BY modified_at DESC, id ASC LIMIT ?`;

// lane-census: scope=ci_run service=github_actions
const CI_BY_BRANCH_SQL = `SELECT modified_at, json_extract(metadata, '$.workflow_name') AS workflow,
    json_extract(metadata, '$.conclusion') AS conclusion FROM item
  WHERE service = 'github_actions' AND type = 'ci_run' AND json_valid(metadata)
    AND LOWER(json_extract(metadata, '$.repo')) = LOWER(?) AND json_extract(metadata, '$.branch') = ?
  ORDER BY modified_at DESC, id ASC LIMIT ?`;

function ciRuns(db: Database, sql: string, repo: string, value: string): DepsCapped<DepsCiRun> {
  const rows = db.query(sql).all(repo, value, DEPS_CI_SCAN_CAP + 1) as {
    modified_at: number;
    workflow: unknown;
    conclusion: unknown;
  }[];
  const read = capped(rows, DEPS_CI_SCAN_CAP);
  return {
    rows: read.rows.map((r) => ({
      workflow: typeof r.workflow === "string" ? r.workflow : "",
      conclusion: typeof r.conclusion === "string" ? r.conclusion : "unknown",
      modifiedAt: r.modified_at,
    })),
    truncated: read.truncated,
  };
}

function fileOwner(db: Database, repoRoot: string, relPath: string): string | null {
  const entity = findFileEntity(db, repoRoot, relPath);
  const top = entity === null ? undefined : ownersOf(db, entity.id)[0];
  return top === undefined ? null : cap(top.label, DEPS_TEXT_CAPS.title);
}

/** `[security.project_repos]` as `agents.security` loads it (G13); `{}` with no config dir. */
export function loadDepsProjectRepos(configDir: string | undefined): Record<string, string> {
  return configDir === undefined
    ? {}
    : { ...loadNimbusSecurityFromConfigDir(configDir).securityProjectRepos };
}

/** The real readers over one database. Views and finding groups are read once and kept. */
export function sqlDepsReaders(
  db: Database,
  opts: {
    readonly projectRepos: Readonly<Record<string, string>>;
    /** Tests only: a smaller `code_import` cap, to exercise the overflow path. */
    readonly codeImportCap?: number;
  },
): DepsReaders {
  let views: readonly ServiceView[] | undefined;
  let groups: readonly FindingGroup[] | undefined;
  return {
    openBotPrs: () => scan(db, OPEN_BOT_PRS_SQL),
    mergedBotPrs: () => scan(db, MERGED_BOT_PRS_SQL),
    serviceViews: () => {
      views ??= buildServiceViews(db);
      return views;
    },
    rootsForRepo: (repo) => graphRootsForRepo(db, `github:${repo}`),
    codeImports: (roots) => codeImports(db, roots, opts.codeImportCap ?? DEPS_CODE_IMPORT_SCAN_CAP),
    declaredIn: (roots, pkg) => declaredIn(db, roots, pkg),
    fileOwner: (root, rel) => fileOwner(db, root, rel),
    findingGroups: () => {
      groups ??= listFindingGroups(db, { projectRepos: opts.projectRepos });
      return groups;
    },
    revertCandidates: (repo) => revertCandidates(db, repo),
    incidentRecords: (service) =>
      listRecords(db, { service, limit: DEPS_INCIDENTS_PER_SERVICE + 1 }).map((r) => ({
        service: r.service ?? service,
        title: cap(r.title, DEPS_TEXT_CAPS.title),
        openedAtMs: r.opened_at_ms,
      })),
    undatedIncident: (service) =>
      db
        .query("SELECT 1 FROM incident_record WHERE service = ? AND opened_at_ms IS NULL LIMIT 1")
        .get(service) !== null,
    hasAnyIncidentRecord: () => db.query("SELECT 1 FROM incident_record LIMIT 1").get() !== null,
    ciRunsByHeadSha: (repo, sha) => ciRuns(db, CI_BY_HEAD_SHA_SQL, repo, sha),
    ciRunsByBranch: (repo, branch) => ciRuns(db, CI_BY_BRANCH_SQL, repo, branch),
  };
}
