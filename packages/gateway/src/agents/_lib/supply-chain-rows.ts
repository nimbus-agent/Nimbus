// The stored rows behind the supply-chain brief, read as they are (not hardened): the filters compare them.
import type { Database } from "bun:sqlite";

export interface ComponentRow {
  readonly purl: string | null;
  readonly ecosystem: string | null;
  readonly name: string;
  readonly version: string | null;
  readonly license_concluded: string | null;
  readonly license_declared: string | null;
}

export interface ChangedRow {
  readonly change: "added" | "removed";
  readonly manifest: string;
  readonly ecosystem: string;
  readonly purl: string | null;
  readonly name: string;
  readonly version: string | null;
  readonly license: string | null;
  readonly source_repository: string | null;
  readonly scope: "runtime" | "development" | "unknown";
  readonly advisories_json: string;
}

export interface FileRow {
  readonly name: string;
  readonly sha256: string;
  readonly is_signed: number;
  readonly state: "verified" | "unverified" | "none";
  readonly reason: string | null;
  readonly commit_sha: string | null;
  readonly workflow: string | null;
  readonly level: string | null;
}

export interface EvidenceRow {
  readonly purl: string;
  readonly state: "attested" | "partial" | "unverified" | "none" | "not_covered";
  readonly repository: string | null;
}

export const componentRows = (db: Database, repo: string): ComponentRow[] =>
  db
    .query(
      `SELECT purl, ecosystem, name, version, license_concluded, license_declared
       FROM sbom_component WHERE repo = ? ORDER BY name, version`,
    )
    .all(repo) as ComponentRow[];

export const changedRows = (db: Database, repo: string, tag: string): ChangedRow[] =>
  db
    .query(
      `SELECT change, manifest, ecosystem, purl, name, version, license, source_repository, scope,
              advisories_json
       FROM sbom_change WHERE repo = ? AND release_tag = ? ORDER BY id`,
    )
    .all(repo, tag) as ChangedRow[];

export const fileRows = (db: Database, repo: string, tag: string): FileRow[] =>
  db
    .query(
      `SELECT name, sha256, is_signed, state, reason, commit_sha, workflow, level
       FROM sbom_artifact WHERE repo = ? AND release_tag = ? ORDER BY is_signed, name`,
    )
    .all(repo, tag) as FileRow[];

/** What npm and PyPI said, by package URL. */
export const evidenceByPurl = (db: Database, repo: string): Map<string, EvidenceRow> =>
  new Map(
    (
      db
        .query(
          `SELECT purl, state, repository FROM package_evidence
           WHERE purl IN (SELECT purl FROM sbom_component WHERE repo = ?1
                          UNION SELECT purl FROM sbom_change WHERE repo = ?1)`,
        )
        .all(repo) as EvidenceRow[]
    ).map((r) => [r.purl, r]),
  );
