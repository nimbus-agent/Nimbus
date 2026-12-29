import type { Database } from "bun:sqlite";

import { CI_BY_PROVIDER } from "../../graph/deployment-edges.ts";
import { deterministicGraphEntityId } from "../../graph/relationship-graph.ts";
import { finiteFieldOrNull, textFieldOrNull } from "../../util/json-values.ts";
import { metadataRecord } from "./item-metadata.ts";
import type { OncallChange, OncallCiRun, OncallDeployment } from "./oncall-types.ts";

/**
 * What a deployment shipped and what built it: the pull request and the CI run behind one deployment. The one
 * lookup for the on-call brief, the incident record and `nimbus cost why`.
 *
 * The graph comes first: its `deployed`, `merged_as` and `built_by` edges (`graph/deployment-edges.ts`) are made
 * from what a deployment really carries, so they also hold for a short commit id and for a run that was indexed
 * after its deployment. A deployment indexed before those edges existed is matched by what the rows say.
 */

/** A row of the index, as far as these lookups read it. */
type ItemRow = {
  id: string;
  service: string;
  title: string;
  url: string | null;
  modified_at: number;
  metadata: string | null;
};

const ITEM_COLUMNS = "i.id, i.service, i.title, i.url, i.modified_at, i.metadata";

export type LinkedChange = {
  readonly change: OncallChange;
  /** How the pull request was found. */
  readonly rule: "graph:deployed+merged_as" | "merge_commit_sha";
};

export type LinkedCiRun = {
  readonly ciRun: OncallCiRun;
  /** How the run was found. */
  readonly rule: "graph:built_by" | "ci_run_external_id";
};

const entityIdOf = (deploymentId: string): string =>
  deterministicGraphEntityId("deployment", deploymentId);

function toChange(row: ItemRow): OncallChange {
  const meta = metadataRecord(row.metadata) ?? {};
  return {
    id: row.id,
    title: row.title,
    url: row.url,
    service: row.service,
    mergedAtMs: finiteFieldOrNull(meta, "merged_at"),
    additions: finiteFieldOrNull(meta, "additions"),
    deletions: finiteFieldOrNull(meta, "deletions"),
    changedFiles: finiteFieldOrNull(meta, "changed_files"),
  };
}

function toCiRun(row: ItemRow): OncallCiRun {
  const meta = metadataRecord(row.metadata) ?? {};
  return {
    id: row.id,
    title: row.title,
    url: row.url,
    service: row.service,
    conclusion: textFieldOrNull(meta, "conclusion"),
    atMs: row.modified_at,
  };
}

/** The first pull request, by id, that was merged as the commit this deployment shipped. */
function linkedPullRequest(db: Database, deploymentId: string): ItemRow | null {
  return db
    .query(
      `SELECT ${ITEM_COLUMNS}
         FROM graph_relation shipped
         JOIN graph_entity c        ON c.id = shipped.to_id AND c.type = 'commit'
         JOIN graph_relation merged ON merged.to_id = c.id AND merged.type = 'merged_as'
         JOIN graph_entity p        ON p.id = merged.from_id AND p.type = 'pr'
         JOIN item i                ON i.id = p.external_id
        WHERE shipped.from_id = ? AND shipped.type = 'deployed'
        ORDER BY c.external_id ASC, p.external_id ASC
        LIMIT 1`,
    )
    .get(entityIdOf(deploymentId)) as ItemRow | null;
}

function pullRequestByMergeCommit(
  db: Database,
  sha: string,
  prServices: readonly string[],
): ItemRow | null {
  if (sha === "" || prServices.length === 0) return null;
  return db
    .query(
      `SELECT ${ITEM_COLUMNS}
         FROM item i
        WHERE i.type = 'pr'
          AND i.service IN (${prServices.map(() => "?").join(",")})
          AND json_valid(i.metadata)
          AND json_extract(i.metadata, '$.merge_commit_sha') = ?
        ORDER BY i.id ASC
        LIMIT 1`,
    )
    .get(...prServices, sha) as ItemRow | null;
}

/**
 * The pull request a deployment shipped, or `null` when none is known.
 *
 * Only the GitHub connector records a merge commit, so on GitLab and Bitbucket this is always `null` and says
 * nothing about whether a change shipped. `prServices` are the forges of the service's repositories; they bound
 * the match by row, which has no other evidence that the two belong together.
 */
export function selectChangeForDeployment(
  db: Database,
  deployment: Pick<OncallDeployment, "id" | "sha">,
  prServices: readonly string[],
): LinkedChange | null {
  const linked = linkedPullRequest(db, deployment.id);
  if (linked !== null) return { change: toChange(linked), rule: "graph:deployed+merged_as" };
  const matched = pullRequestByMergeCommit(db, deployment.sha, prServices);
  return matched === null ? null : { change: toChange(matched), rule: "merge_commit_sha" };
}

function linkedCiRun(db: Database, deploymentId: string): ItemRow | null {
  return db
    .query(
      `SELECT ${ITEM_COLUMNS}
         FROM graph_relation built
         JOIN graph_entity r ON r.id = built.to_id AND r.type = 'ci_run'
         JOIN item i         ON i.id = r.external_id
        WHERE built.from_id = ? AND built.type = 'built_by'
        ORDER BY r.external_id ASC
        LIMIT 1`,
    )
    .get(entityIdOf(deploymentId)) as ItemRow | null;
}

/** By the id in `deployment_items.ci_run_external_id`, which no writer fills today. */
function ciRunByExternalId(db: Database, externalId: string | null): ItemRow | null {
  if (externalId === null || externalId === "") return null;
  return db
    .query(
      `SELECT ${ITEM_COLUMNS}
         FROM item i
        WHERE i.type = 'ci_run' AND (i.external_id = ? OR i.id = ?)
        ORDER BY i.modified_at DESC, i.id ASC
        LIMIT 1`,
    )
    .get(externalId, externalId) as ItemRow | null;
}

/** The CI run that built a deployment, or `null`; {@link whyNoCiRun} says why there is none. */
export function selectCiRunForDeployment(
  db: Database,
  deployment: Pick<OncallDeployment, "id" | "ciRunExternalId">,
): LinkedCiRun | null {
  const linked = linkedCiRun(db, deployment.id);
  if (linked !== null) return { ciRun: toCiRun(linked), rule: "graph:built_by" };
  const named = ciRunByExternalId(db, deployment.ciRunExternalId);
  return named === null ? null : { ciRun: toCiRun(named), rule: "ci_run_external_id" };
}

/**
 * - `not_reported`: the deployment was reported without a run id.
 * - `unsupported_provider`: it names a run, of a CI service whose runs cannot be matched by their id.
 * - `not_indexed`: it names a run that is not in the index, or that ran for another commit.
 */
export type NoCiRunReason = "not_reported" | "unsupported_provider" | "not_indexed";

/** Why {@link selectCiRunForDeployment} found nothing for this deployment. */
export function whyNoCiRun(
  db: Database,
  deployment: Pick<OncallDeployment, "id" | "provider" | "ciRunExternalId">,
): NoCiRunReason {
  if (deployment.ciRunExternalId !== null) return "not_indexed";
  // lane-census: scope=deployment
  const row = db
    .query(
      `SELECT json_extract(metadata, '$.run_id') AS run_id
         FROM item
        WHERE id = ? AND json_valid(metadata)`,
    )
    .get(deployment.id) as { run_id: unknown } | null;
  if (typeof row?.run_id !== "string" || row.run_id === "") return "not_reported";
  return Object.hasOwn(CI_BY_PROVIDER, deployment.provider)
    ? "not_indexed"
    : "unsupported_provider";
}
