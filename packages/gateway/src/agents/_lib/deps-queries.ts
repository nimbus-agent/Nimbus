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
import {
  DEPS_INCIDENTS_PER_SERVICE,
  DEPS_TEXT_CAPS,
  type DepsBump,
  type DepsPrRow,
} from "./deps-types.ts";

/** Bot PR rows read per brief (open, then merged); past it the brief says the oldest were not read. */
export const DEPS_PR_SCAN_CAP = 2000;
const CODE_IMPORT_SCAN_CAP = 10_000;
const REVERT_SCAN_CAP = 500;
const CI_SCAN_CAP = 200;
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

export interface DepsPrScan {
  readonly rows: readonly DepsPrRow[];
  /** More rows matched than {@link DEPS_PR_SCAN_CAP}. */
  readonly truncated: boolean;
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
  readonly codeImports: (roots: readonly string[] | null) => readonly DepsCodeImport[];
  /** Manifest paths (`package.json`) under the roots that declare the npm package. */
  readonly declaredIn: (roots: readonly string[], packageName: string) => readonly string[];
  readonly fileOwner: (repoRoot: string, relPath: string) => string | null;
  readonly findingGroups: () => readonly FindingGroup[];
  /** Indexed PRs on the repo whose title starts `Revert "` (exact matching is the caller's). */
  readonly revertCandidates: (repo: string) => readonly { number: number; title: string }[];
  /** Newest first, at most {@link DEPS_INCIDENTS_PER_SERVICE} + 1 (one more tells "more than 500"). */
  readonly incidentRecords: (service: string) => readonly DepsIncidentRow[];
  readonly hasAnyIncidentRecord: () => boolean;
  readonly ciRunsByHeadSha: (repo: string, headSha: string) => readonly DepsCiRun[];
  readonly ciRunsByBranch: (repo: string, branch: string) => readonly DepsCiRun[];
}

const cap = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);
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
  if (pkg === null || to === null) return null;
  const optional = (k: string, n: number): string | null => {
    const s = str(b[k]);
    return s === null ? null : cap(s, n);
  };
  return {
    bot: cap(str(b["bot"]) ?? "unknown", 32),
    ecosystem: optional("ecosystem", 32),
    package: cap(pkg, DEPS_TEXT_CAPS.package),
    from: optional("from", DEPS_TEXT_CAPS.version),
    to: cap(to, DEPS_TEXT_CAPS.version),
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

function scan(db: Database, sql: string): DepsPrScan {
  const rows = db.query(sql).all(DEPS_PR_SCAN_CAP + 1) as PrDbRow[];
  const truncated = rows.length > DEPS_PR_SCAN_CAP;
  return { rows: rows.slice(0, DEPS_PR_SCAN_CAP).map(toPrRow), truncated };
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

function chunked<T>(items: readonly string[], run: (chunk: readonly string[]) => T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(...run(items.slice(i, i + CHUNK)));
  return out;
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
    file: cap(file, DEPS_TEXT_CAPS.path),
    modules: modules.filter((m): m is string => typeof m === "string"),
  };
}

function codeImports(db: Database, roots: readonly string[] | null): DepsCodeImport[] {
  const base = `SELECT metadata FROM item WHERE service = 'filesystem' AND type = 'code_import' AND json_valid(metadata)`;
  const read = (sql: string, params: readonly (string | number)[]): DepsCodeImport[] =>
    (db.query(sql).all(...params) as { metadata: string }[]).flatMap((r) => toImport(r) ?? []);
  if (roots === null) return read(`${base} ORDER BY id LIMIT ?`, [CODE_IMPORT_SCAN_CAP]);
  return chunked(roots, (c) =>
    read(
      `${base} AND json_extract(metadata, '$.repoRoot') IN (${c.map(() => "?").join(",")}) ORDER BY id LIMIT ?`,
      [...c, CODE_IMPORT_SCAN_CAP],
    ),
  );
}

function declaredIn(db: Database, roots: readonly string[], packageName: string): string[] {
  const paths = chunked(roots, (c) =>
    (
      db
        .query(
          `SELECT json_extract(metadata, '$.manifestPath') AS manifest FROM item
            WHERE service = 'filesystem' AND type = 'dependency' AND json_valid(metadata)
              AND json_extract(metadata, '$.packageName') = ?
              AND json_extract(metadata, '$.repoRoot') IN (${c.map(() => "?").join(",")})
            ORDER BY id LIMIT 50`,
        )
        .all(packageName, ...c) as { manifest: unknown }[]
    ).flatMap((r) =>
      typeof r.manifest === "string" ? [cap(r.manifest, DEPS_TEXT_CAPS.path)] : [],
    ),
  );
  return [...new Set(paths)].sort();
}

function revertCandidates(db: Database, repo: string): { number: number; title: string }[] {
  const rows = db
    .query(
      `SELECT title, json_extract(metadata, '$.number') AS number FROM item
        WHERE service = 'github' AND type = 'pr' AND json_valid(metadata)
          AND LOWER(json_extract(metadata, '$.repo')) = LOWER(?) AND title LIKE 'Revert "%'
        ORDER BY id LIMIT ?`,
    )
    .all(repo, REVERT_SCAN_CAP) as { title: string; number: unknown }[];
  return rows.map((r) => ({ number: posInt(r.number) ?? 0, title: r.title }));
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

function ciRuns(db: Database, sql: string, repo: string, value: string): DepsCiRun[] {
  const rows = db.query(sql).all(repo, value, CI_SCAN_CAP) as {
    modified_at: number;
    workflow: unknown;
    conclusion: unknown;
  }[];
  return rows.map((r) => ({
    workflow: typeof r.workflow === "string" ? r.workflow : "",
    conclusion: typeof r.conclusion === "string" ? r.conclusion : "unknown",
    modifiedAt: r.modified_at,
  }));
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
  opts: { readonly projectRepos: Readonly<Record<string, string>> },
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
    codeImports: (roots) => codeImports(db, roots),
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
    hasAnyIncidentRecord: () => db.query("SELECT 1 FROM incident_record LIMIT 1").get() !== null,
    ciRunsByHeadSha: (repo, sha) => ciRuns(db, CI_BY_HEAD_SHA_SQL, repo, sha),
    ciRunsByBranch: (repo, branch) => ciRuns(db, CI_BY_BRANCH_SQL, repo, branch),
  };
}
