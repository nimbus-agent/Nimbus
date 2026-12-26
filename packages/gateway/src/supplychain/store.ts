/**
 * The one writer of the V122 tables (static D56). Every row goes through the honeytoken check first,
 * as a synced item does (I69), and nothing is written once the run's signal is aborted or the rows
 * were erased since the store was opened: a removal or a data delete must not see them come back.
 */
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { noteErasure, watchErasure } from "../db/erasure-watch.ts";
import { dbRun, dbStmtRun, dbTransaction, escapeIdentifier } from "../db/write.ts";
import { withoutHoneytokens } from "../honeytoken/item-redact.ts";
import {
  type Component,
  type DependencyChange,
  type PackageEvidence,
  type ReleaseFile,
  type RepoState,
  type StepState,
  SUPPLY_CHAIN_SERVICE_ID,
  type SupplyStep,
} from "./types.ts";

const TABLES_BY_REPO = ["supply_repo_state", "sbom_artifact", "sbom_component", "sbom_change"];
/** An answer older than this is asked again: a file can be added to a PyPI version later. */
const EVIDENCE_MAX_AGE_MS = 30 * 86_400_000;

function insertAll(
  db: Database,
  table: string,
  columns: readonly string[],
  rows: readonly (readonly SQLQueryBindings[])[],
): void {
  const marks = columns.map(() => "?").join(", ");
  const statement = db.prepare(
    `INSERT INTO ${escapeIdentifier(table)} (${columns.map(escapeIdentifier).join(", ")}) VALUES (${marks})`,
  );
  try {
    for (const row of rows) dbStmtRun(statement, ...row);
  } finally {
    statement.finalize();
  }
}

/** Drops every repository `keep` does not name, and the evidence no remaining repository uses. */
function dropUnlisted(db: Database, keep: readonly string[]): void {
  const listed = JSON.stringify(keep);
  for (const table of TABLES_BY_REPO) {
    dbRun(
      db,
      `DELETE FROM ${escapeIdentifier(table)} WHERE repo NOT IN (SELECT value FROM json_each(?))`,
      [listed],
    );
  }
  dbRun(
    db,
    `DELETE FROM package_evidence
     WHERE purl NOT IN (SELECT purl FROM sbom_component WHERE purl IS NOT NULL)
       AND purl NOT IN (SELECT purl FROM sbom_change WHERE purl IS NOT NULL)`,
  );
}

/** Erases everything the sync stored, when the service being removed is GitHub or the sync itself. */
export function eraseSupplyChainForService(db: Database, service: string): void {
  if (service !== SUPPLY_CHAIN_SERVICE_ID && service !== "github") return;
  noteErasure(SUPPLY_CHAIN_SERVICE_ID);
  dropUnlisted(db, []);
}

interface RepoRow {
  repo: string;
  last_attempt_at: number;
  latest_release_tag: string | null;
  changes_release_tag: string | null;
  artifacts_release_tag: string | null;
  sbom_report_id: string | null;
  steps_json: string;
}

export function readRepoStates(db: Database): RepoState[] {
  const rows = db
    .query("SELECT * FROM supply_repo_state ORDER BY last_attempt_at, repo")
    .all() as RepoRow[];
  return rows.map((r) => ({
    repo: r.repo,
    lastAttemptAt: r.last_attempt_at,
    latestReleaseTag: r.latest_release_tag,
    changesReleaseTag: r.changes_release_tag,
    artifactsReleaseTag: r.artifacts_release_tag,
    sbomReportId: r.sbom_report_id,
    steps: JSON.parse(r.steps_json) as RepoState["steps"],
  }));
}

export interface SupplyChainStore {
  /** The listed repositories, the one tried longest ago first. Drops the ones no longer listed. */
  begin(repos: readonly string[]): readonly string[];
  attempt(repo: string, now: number): RepoState;
  /** `gap` alone is a failure and keeps the last success; with `ok` the step worked, not whole. */
  step(repo: string, step: SupplyStep, result: { ok?: number; gap?: string }): void;
  /** The setting that ran the step is off: nothing is known of it, and nothing is claimed. */
  forgetStep(repo: string, step: SupplyStep): void;
  saveRelease(repo: string, tag: string | null): void;
  saveChanges(repo: string, tag: string, changes: readonly DependencyChange[]): void;
  saveComponents(repo: string, components: readonly Component[]): void;
  saveArtifacts(repo: string, tag: string, files: readonly ReleaseFile[], now: number): void;
  saveReportId(repo: string, id: string | null): void;
  /**
   * npm and PyPI package URLs with no answer that still holds, the changed ones first. One whose
   * answer could not be read is asked again in the next run, after the others.
   */
  packagesToAsk(rootsVersion: string, now: number): string[];
  saveEvidence(purl: string, evidence: PackageEvidence, rootsVersion: string, now: number): void;
  /** The answer could not be read. An answer that was read before stays. */
  saveUnreadable(purl: string, rootsVersion: string, now: number): void;
}

export function supplyChainStore(db: Database, signal: AbortSignal): SupplyChainStore {
  const assertNotErased = watchErasure(SUPPLY_CHAIN_SERVICE_ID);
  const write = (work: () => void): void => {
    signal.throwIfAborted();
    assertNotErased();
    dbTransaction(db, work);
  };
  const clean = <T>(repo: string, value: T): T =>
    withoutHoneytokens({ service: SUPPLY_CHAIN_SERVICE_ID, externalId: repo, value }).value;
  const stateOf = (repo: string): RepoState | undefined =>
    readRepoStates(db).find((s) => s.repo === repo);
  const saveStep = (repo: string, step: SupplyStep, next: StepState | undefined): void => {
    const steps = { ...stateOf(repo)?.steps, [step]: next };
    dbRun(db, "UPDATE supply_repo_state SET steps_json = ? WHERE repo = ?", [
      JSON.stringify(steps),
      repo,
    ]);
  };
  return {
    begin(repos) {
      write(() => dropUnlisted(db, repos));
      const known = readRepoStates(db).map((s) => s.repo);
      return [...repos.filter((r) => !known.includes(r)), ...known];
    },
    attempt(repo, now) {
      write(() =>
        dbRun(
          db,
          `INSERT INTO supply_repo_state (repo, last_attempt_at) VALUES (?, ?)
           ON CONFLICT(repo) DO UPDATE SET last_attempt_at = excluded.last_attempt_at`,
          [repo, now],
        ),
      );
      const state = stateOf(repo);
      if (state === undefined) throw new Error("the repository's state was not stored");
      return state;
    },
    step(repo, step, { ok, gap }) {
      write(() => {
        const okAt = ok ?? stateOf(repo)?.steps[step]?.okAt ?? null;
        saveStep(repo, step, { okAt, gap: clean(repo, gap ?? null) });
      });
    },
    forgetStep(repo, step) {
      write(() => saveStep(repo, step, undefined));
    },
    saveRelease(repo, tag) {
      write(() => {
        dbRun(db, "UPDATE supply_repo_state SET latest_release_tag = ? WHERE repo = ?", [
          clean(repo, tag),
          repo,
        ]);
        if (tag !== null) return;
        dbRun(db, "DELETE FROM sbom_change WHERE repo = ?", [repo]);
        dbRun(db, "DELETE FROM sbom_artifact WHERE repo = ?", [repo]);
        dbRun(
          db,
          "UPDATE supply_repo_state SET changes_release_tag = NULL, artifacts_release_tag = NULL WHERE repo = ?",
          [repo],
        );
      });
    },
    saveChanges(repo, rawTag, raw) {
      const { tag, changes } = clean(repo, { tag: rawTag, changes: raw });
      write(() => {
        dbRun(db, "DELETE FROM sbom_change WHERE repo = ?", [repo]);
        insertAll(
          db,
          "sbom_change",
          [
            "repo",
            "release_tag",
            "change",
            "manifest",
            "ecosystem",
            "purl",
            "name",
            "version",
            "license",
            "source_repository",
            "scope",
            "advisories_json",
          ],
          changes.map((c) => [
            repo,
            tag,
            c.change,
            c.manifest,
            c.ecosystem,
            c.purl,
            c.name,
            c.version,
            c.license,
            c.sourceRepository,
            c.scope,
            JSON.stringify(c.advisories),
          ]),
        );
        dbRun(db, "UPDATE supply_repo_state SET changes_release_tag = ? WHERE repo = ?", [
          tag,
          repo,
        ]);
      });
    },
    saveComponents(repo, raw) {
      const components = clean(repo, raw);
      write(() => {
        dbRun(db, "DELETE FROM sbom_component WHERE repo = ?", [repo]);
        insertAll(
          db,
          "sbom_component",
          ["repo", "purl", "ecosystem", "name", "version", "license_concluded", "license_declared"],
          components.map((c) => [
            repo,
            c.purl,
            c.ecosystem,
            c.name,
            c.version,
            c.licenseConcluded,
            c.licenseDeclared,
          ]),
        );
      });
    },
    saveArtifacts(repo, rawTag, raw, now) {
      const { tag, files } = clean(repo, { tag: rawTag, files: raw });
      write(() => {
        dbRun(db, "DELETE FROM sbom_artifact WHERE repo = ?", [repo]);
        insertAll(
          db,
          "sbom_artifact",
          [
            "repo",
            "release_tag",
            "name",
            "sha256",
            "is_signed",
            "state",
            "reason",
            "instance",
            "logged",
            "commit_sha",
            "workflow",
            "level",
            "checked_at",
          ],
          files.map((f) => [
            repo,
            tag,
            f.name,
            f.sha256,
            f.state === "verified" && f.logged ? 1 : 0,
            f.state,
            f.reason,
            f.instance,
            f.logged ? 1 : 0,
            f.commit,
            f.workflow,
            f.level,
            now,
          ]),
        );
        dbRun(db, "UPDATE supply_repo_state SET artifacts_release_tag = ? WHERE repo = ?", [
          tag,
          repo,
        ]);
      });
    },
    saveReportId(repo, id) {
      write(() =>
        dbRun(db, "UPDATE supply_repo_state SET sbom_report_id = ? WHERE repo = ?", [id, repo]),
      );
    },
    packagesToAsk(rootsVersion, now) {
      const rows = db
        .query(
          `SELECT purl, MIN(rank) AS rank,
             purl IN (SELECT purl FROM package_evidence WHERE reason = 'unreadable') AS unread
           FROM (
             SELECT purl, 0 AS rank FROM sbom_change
             UNION ALL SELECT purl, 1 AS rank FROM sbom_component
           )
           WHERE (purl LIKE 'pkg:npm/%' OR purl LIKE 'pkg:pypi/%')
             AND purl NOT IN (
               SELECT purl FROM package_evidence
               WHERE checked_at > ? AND reason IS NOT 'unreadable'
                 AND (state <> 'unverified' OR roots_version = ?)
             )
           GROUP BY purl ORDER BY unread, rank, purl`,
        )
        .all(now - EVIDENCE_MAX_AGE_MS, rootsVersion) as { purl: string }[];
      return rows.map((r) => r.purl);
    },
    saveUnreadable(purl, rootsVersion, now) {
      write(() =>
        dbRun(
          db,
          `INSERT INTO package_evidence (purl, state, reason, roots_version, checked_at)
           VALUES (?, 'unverified', 'unreadable', ?, ?)
           ON CONFLICT (purl) DO UPDATE SET checked_at = excluded.checked_at
             WHERE reason = 'unreadable'`,
          [purl, rootsVersion, now],
        ),
      );
    },
    saveEvidence(purl, raw, rootsVersion, now) {
      const evidence = clean(purl, raw);
      write(() =>
        dbRun(
          db,
          `INSERT OR REPLACE INTO package_evidence
             (purl, state, reason, repository, files_asked, files_total, roots_version, checked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            purl,
            evidence.state,
            evidence.reason,
            evidence.repository,
            evidence.filesAsked,
            evidence.filesTotal,
            rootsVersion,
            now,
          ],
        ),
      );
    },
  };
}
