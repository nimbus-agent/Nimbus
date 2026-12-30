/**
 * What happened to a deployment after it: a rollback that Nimbus ran, an earlier commit deployed again, a merged
 * revert of its pull request. Read when the list is shown and never stored, because it changes after the record.
 * Undone is not proven guilty: a rollback is often a precaution.
 */

import type { Database } from "bun:sqlite";
import { selectDeploymentsBetween } from "../agents/_lib/oncall-queries.ts";
import { isRevertTitle } from "../util/revert-title.ts";
import type { CandidateDeployment, ChangeCandidate, PrView } from "./incident-record-types.ts";
import { oneLine } from "./lanes/caps.ts";
import { sameRevision } from "./same-revision.ts";

type ByItem = { readonly atMs: number; readonly title: string; readonly url: string | null };

export type Undone =
  | { readonly by: "nimbus_rollback"; readonly atMs: number; readonly proposalId: string }
  | ({ readonly by: "redeployment"; readonly deploymentId: string } & ByItem)
  | ({ readonly by: "revert"; readonly prId: string } & ByItem);

const DEPLOYMENTS_READ = 50;
const ROWS_READ = 20;
/** The longest title that a sync keeps: one of this length may have been cut. */
const TITLE_KEPT = 512;

function rollbacksOf(db: Database, dep: CandidateDeployment): Undone[] {
  // `updated_at_ms` also moves when an undo is tried, so it only stands in for a missing time.
  const rows = db
    .query(
      `SELECT id, COALESCE(executed_at_ms, updated_at_ms) AS at_ms FROM incident_proposal
        WHERE kind = 'rollback_deploy' AND status = 'executed'
          AND (undo_status IS NULL OR undo_status <> 'undone')
          AND CASE WHEN json_valid(evidence_json) THEN json_extract(evidence_json, '$.items[0]') END = ?
          AND COALESCE(executed_at_ms, updated_at_ms) > ?
        ORDER BY at_ms ASC, id ASC LIMIT ?`,
    )
    .all(dep.id, dep.startedAtMs, ROWS_READ) as { id: string; at_ms: number }[];
  return rows.map((r) => ({ by: "nimbus_rollback", atMs: r.at_ms, proposalId: r.id }));
}

type LaterRow = {
  id: string;
  sha: string;
  started_at_ms: number;
  title: string | null;
  url: string | null;
};

/** The index knows no commit history: an earlier commit is one that this environment had before. */
function redeploymentOf(db: Database, service: string, dep: CandidateDeployment): Undone[] {
  const before = selectDeploymentsBetween(db, [service], [dep.environment], {
    fromMs: 0,
    beforeMs: dep.startedAtMs,
    limit: DEPLOYMENTS_READ,
    onlySuccessful: true,
  }).rows.filter((d) => !sameRevision(d.sha, dep.sha));
  if (before.length === 0) return [];
  const later = db
    .query(
      `SELECT d.id, d.sha, d.started_at_ms, i.title, i.url
         FROM deployment_items d LEFT JOIN item i ON i.id = d.id
        WHERE d.nimbus_service_id = ? AND d.environment = ? AND d.started_at_ms > ?
          AND d.conclusion = 'success'
        ORDER BY d.started_at_ms ASC, d.id ASC LIMIT ?`,
    )
    .all(service, dep.environment, dep.startedAtMs, DEPLOYMENTS_READ) as LaterRow[];
  const back = later.find((l) => before.some((b) => sameRevision(b.sha, l.sha)));
  if (back === undefined) return [];
  return [
    {
      by: "redeployment",
      atMs: back.started_at_ms,
      deploymentId: back.id,
      title: oneLine(back.title ?? back.id),
      url: back.url,
    },
  ];
}

type PrRow = { id: string; title: string; url: string | null; merged_at: number };

/** The full title, as the index holds it; null when it is no name of a change, or may be cut. */
// lane-census: scope=pr service=github
function fullTitleOf(db: Database, prId: string): { title: string; repo: string } | null {
  const row = db
    .query(
      `SELECT title, CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.repo') END AS repo
         FROM item WHERE id = ?`,
    )
    .get(prId) as { title: string; repo: unknown } | null;
  if (row === null || typeof row.repo !== "string") return null;
  if (!/\p{L}/u.test(row.title) || row.title.length >= TITLE_KEPT) return null;
  return { title: row.title, repo: row.repo };
}

type RevertOf = { readonly service: string; readonly repo: string; readonly head: string };

/** The merged pull requests of one repository whose title begins with `head` (`Revert "<title>"`), oldest first. */
export type FindReverts = (of: RevertOf, afterMs: number) => readonly PrRow[];

// lane-census: scope=pr service=github
const revertsSearched =
  (db: Database): FindReverts =>
  ({ service, repo, head }, afterMs) =>
    db
      .query(
        `SELECT id, title, url, merged_at FROM (
         SELECT id, title, url,
                CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.merged_at') END AS merged_at,
                CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.repo') END AS repo
           FROM item
          WHERE service = ? AND type = 'pr' AND modified_at > ? AND substr(title, 1, length(?)) = ?)
        WHERE repo = ? AND merged_at > ?
        ORDER BY merged_at ASC, id ASC LIMIT ?`,
      )
      .all(service, afterMs, head, head, repo, afterMs, ROWS_READ) as PrRow[];

type RevertRow = PrRow & { service: string; repo: string; modified_at: number };

const revertKey = ({ service, repo, head }: RevertOf): string =>
  JSON.stringify([service, repo, head]);

/** The same answers out of one reading of all reverts since then, for a caller that asks about many deployments. */
// lane-census: scope=pr service=github
export function revertsRead(db: Database, sinceMs: number): FindReverts {
  const rows = db
    .query(
      `SELECT id, service, title, url, modified_at, merged_at, repo FROM (
         SELECT id, service, title, url, modified_at,
                CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.merged_at') END AS merged_at,
                CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.repo') END AS repo
           FROM item
          WHERE type = 'pr' AND modified_at > ? AND substr(title, 1, 8) = 'Revert "')
        WHERE typeof(repo) = 'text' AND merged_at > ?
        ORDER BY merged_at ASC, id ASC`,
    )
    .all(sinceMs, sinceMs) as RevertRow[];
  // What follows the last quotation mark is at most the number of the pull request.
  const byHead = Map.groupBy(rows, ({ service, repo, title }) =>
    revertKey({ service, repo, head: title.slice(0, title.lastIndexOf('"') + 1) }),
  );
  return (of, afterMs) =>
    (byHead.get(revertKey(of)) ?? [])
      .filter((r) => r.modified_at > afterMs && r.merged_at > afterMs)
      .slice(0, ROWS_READ);
}

function revertsOf(
  db: Database,
  pr: PrView | null,
  startedAtMs: number,
  find: FindReverts,
): Undone[] {
  const reverted = pr === null ? null : fullTitleOf(db, pr.id);
  if (pr === null || reverted === null) return [];
  const { title, repo } = reverted;
  return find({ service: pr.service, repo, head: `Revert "${title}"` }, startedAtMs)
    .filter((r) => isRevertTitle(r.title, title))
    .map((r) => ({
      by: "revert",
      atMs: r.merged_at,
      prId: r.id,
      title: oneLine(r.title),
      url: r.url,
    }));
}

/** Oldest first. */
export function undoneOf(
  db: Database,
  c: ChangeCandidate,
  find: FindReverts = revertsSearched(db),
): readonly Undone[] {
  return [
    ...rollbacksOf(db, c.deployment),
    ...redeploymentOf(db, c.service, c.deployment),
    ...revertsOf(db, c.pr, c.deployment.startedAtMs, find),
  ].sort((a, b) => a.atMs - b.atMs);
}
