/** Real-SQLite seeds for the deps-update sections (Phase 12 slice 7, Task 7.3): every item shape the readers read. */
import type { Database } from "bun:sqlite";

import {
  upsertGraphEntityNamespaced,
  upsertGraphRelation,
} from "../../../graph/relationship-graph.ts";
import { upsertIndexedItem } from "../../../index/item-store.ts";
import { fileExternalId } from "../../../ownership/ownership-pass.ts";
import { DAY, NOW } from "./security-seed.ts";

export { DAY, freshDb, NOW } from "./security-seed.ts";

export type BumpSeed = {
  ecosystem?: string | null;
  package?: string;
  from?: string | null;
  to?: string;
  manifest_path?: string | null;
  source_repo_url?: string | null;
};

export const bump = (over: BumpSeed = {}): Record<string, unknown> => ({
  bot: "dependabot",
  ecosystem: "npm",
  package: "lodash",
  from: "4.17.20",
  to: "4.17.21",
  manifest_path: "package.json",
  source_repo_url: "https://github.com/lodash/lodash",
  ...over,
});

export type PrSeed = {
  id: string;
  repo?: string;
  number?: number;
  title?: string;
  state?: "open" | "merged" | "closed";
  bot?: string | null;
  kind?: "maintenance";
  bumps?: Record<string, unknown>[] | null;
  branch?: string;
  headSha?: string;
  mergedAt?: number;
  modifiedAt?: number;
};

/** A GitHub PR item; a bot PR by default (`bot: null` for a human PR). */
export function pr(db: Database, s: PrSeed): void {
  const metadata: Record<string, unknown> = {
    state: s.state ?? "open",
    repo: s.repo ?? "acme/pay",
    number: s.number ?? 1,
    meta_v: 1,
  };
  if (s.bot !== null) metadata["bot_pr"] = s.bot ?? "dependabot";
  if (s.kind !== undefined) metadata["bot_pr_kind"] = s.kind;
  if (s.bumps !== null) metadata["dependency_bumps"] = s.bumps ?? [bump()];
  if (s.branch !== undefined) metadata["branch"] = s.branch;
  if (s.headSha !== undefined) metadata["head_sha"] = s.headSha;
  if (s.mergedAt !== undefined) metadata["merged_at"] = s.mergedAt;
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId: s.id,
    title: s.title ?? "Bump lodash from 4.17.20 to 4.17.21",
    url: `https://github.com/${s.repo ?? "acme/pay"}/pull/${s.number ?? 1}`,
    modifiedAt: s.modifiedAt ?? NOW,
    syncedAt: NOW,
    metadata,
  });
}

export function codeImport(db: Database, root: string, file: string, modules: string[]): void {
  upsertIndexedItem(db, {
    service: "filesystem",
    type: "code_import",
    externalId: `imp:${root}:${file}`,
    title: file,
    modifiedAt: NOW,
    syncedAt: NOW,
    metadata: { repoRoot: root, file, modules },
  });
}

export function dependencyItem(
  db: Database,
  root: string,
  manifestPath: string,
  name: string,
): void {
  upsertIndexedItem(db, {
    service: "filesystem",
    type: "dependency",
    externalId: `dep:${root}:${manifestPath}:${name}:dependency`,
    title: `${name}@^1.0.0`,
    modifiedAt: NOW,
    syncedAt: NOW,
    metadata: {
      packageName: name,
      version: "^1.0.0",
      kind: "dependency",
      manifestPath,
      repoRoot: root,
    },
  });
}

/** A Snyk finding (projected into `security_finding`). */
export function finding(
  db: Database,
  s: {
    id: string;
    /** `null`: no repository URL (a project finding, resolved through `[security.project_repos]`). */
    repo?: string | null;
    project?: string;
    cve?: string;
    eco?: string;
    pkg?: string;
    version: string;
    fix?: string;
    severity?: string;
  },
): void {
  upsertIndexedItem(db, {
    service: "snyk",
    type: "vulnerability",
    externalId: s.id,
    title: `vuln ${s.id}`,
    modifiedAt: NOW - DAY,
    syncedAt: NOW - DAY,
    metadata: {
      severity: s.severity ?? "High",
      advisory_ids: [s.cve ?? `CVE-2026-${s.id}`],
      affected_package: s.pkg ?? "lodash",
      affected_versions: [s.version],
      ...(s.repo === null ? {} : { remote_repo_url: `https://github.com/${s.repo ?? "acme/pay"}` }),
      ...(s.project === undefined ? {} : { project_id: s.project }),
      ecosystem: s.eco ?? "npm",
      ignored: false,
      ...(s.fix === undefined ? {} : { fix_version: s.fix }),
    },
  });
}

export function ciRun(
  db: Database,
  s: {
    id: string;
    repo?: string;
    headSha?: string;
    branch?: string;
    workflow?: string;
    conclusion: string;
    modifiedAt?: number;
  },
): void {
  upsertIndexedItem(db, {
    service: "github_actions",
    type: "ci_run",
    externalId: s.id,
    title: `run ${s.id}`,
    modifiedAt: s.modifiedAt ?? NOW,
    syncedAt: NOW,
    metadata: {
      repo: s.repo ?? "acme/pay",
      conclusion: s.conclusion,
      workflow_name: s.workflow ?? "ci",
      meta_v: 1,
      ...(s.headSha === undefined ? {} : { head_sha: s.headSha }),
      ...(s.branch === undefined ? {} : { branch: s.branch }),
    },
  });
}

let incidentN = 0;
export function incident(
  db: Database,
  service: string,
  openedAtMs: number | null,
  title = "outage",
): void {
  incidentN += 1;
  db.run(
    `INSERT INTO incident_record (id, trigger_item_id, trigger_service, trigger_type, service, title, severity,
       opened_at_ms, status, version, assembled_at_ms, checked_at_ms, record_sha256, cited_services, record_json, markdown)
     VALUES (?, ?, 'pagerduty', 'incident', ?, ?, 'p1', ?, 'closed', 1, 1, 1, 'h', '[]', '{}', 'm')`,
    [`inc-${String(incidentN)}`, `pagerduty:${String(incidentN)}`, service, title, openedAtMs],
  );
}

/** A declared service (`[[service]]` in nimbus.toml, as the index holds it) binding repo URNs. */
export function service(db: Database, id: string, repos: string[]): void {
  upsertIndexedItem(db, {
    service: "nimbus",
    type: "service",
    externalId: `service:${id}`,
    title: id,
    modifiedAt: NOW,
    syncedAt: NOW,
    metadata: { repos },
  });
}

/** `workspace(filesystem:<root>) --tracks_remote--> repo(<repoUrn>)`, as the ownership pass writes it. */
export function linkRoot(db: Database, root: string, repoUrn: string): void {
  const ws = upsertGraphEntityNamespaced(db, {
    type: "workspace",
    externalId: `filesystem:${root}`,
    label: root,
    service: "filesystem",
    writer: "symbols",
    metadata: {},
  });
  const repo = upsertGraphEntityNamespaced(db, {
    type: "repo",
    externalId: repoUrn,
    label: repoUrn,
    service: "github",
    writer: "ownership",
    metadata: {},
  });
  upsertGraphRelation(db, ws, repo, "tracks_remote", 0);
}

/** `person(<owner>) --owns--> source_file(<root>:<relPath>)`. */
export function ownFile(db: Database, root: string, relPath: string, owner: string): void {
  const file = upsertGraphEntityNamespaced(db, {
    type: "source_file",
    externalId: fileExternalId(root, relPath),
    label: relPath,
    service: "filesystem",
    writer: "symbols",
    metadata: {},
  });
  const person = upsertGraphEntityNamespaced(db, {
    type: "person",
    externalId: `p:${owner}`,
    label: owner,
    service: "filesystem",
    writer: "ownership",
    metadata: {},
  });
  upsertGraphRelation(db, person, file, "owns", 0, 0.8);
}
