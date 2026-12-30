/** A service's production deploys: the ones CI reported (`nimbus deploy annotate`) and the CI runs that look like one. */

import type { Database } from "bun:sqlite";
import { CI_BY_PROVIDER, RUN_ID_PATTERN } from "../../graph/deployment-edges.ts";
import { parseJsonObject } from "../../util/json-object.ts";
import { canonicalizeUrl } from "../../util/url-canonical.ts";
import {
  distinctCiServiceColumns,
  forgeOf,
  isSameRepo,
  type ParsedDoraRepoUrn,
  providerServiceColumns,
  type ServiceConfig,
} from "../dora-config.ts";
import { type CiRun, type Rollout, rolloutsOf } from "./rollouts.ts";
import type { Deploy } from "./types.ts";

const DAY_MS = 86_400_000;

/** The providers whose run ids are known to be the number in the stored run's id. */
const RUN_ID_PROVIDERS: ReadonlySet<string> = new Set(["github-actions", "gitlab"]);

const isRepoOf = (service: string, repo: unknown, urn: ParsedDoraRepoUrn): boolean =>
  forgeOf(service, repo) === urn.provider && isSameRepo(service, repo, urn.providerId);

/**
 * Whether an indexed row belongs to a configured repository. The row's own `service` must be one the URN's
 * provider writes: `acme/shop` on GitHub and `acme/shop` on GitLab are two repositories.
 */
export function repoLikeMatchesUrn(
  item: {
    readonly service: string;
    readonly externalId: string;
    readonly metadata: Record<string, unknown> | null;
  },
  urn: ParsedDoraRepoUrn,
): boolean {
  const { metadata, externalId } = item;
  if (metadata === null) return false;
  const { ciServices, prServices } = providerServiceColumns(urn.provider);
  if (!ciServices.includes(item.service) && !prServices.includes(item.service)) return false;
  switch (urn.provider) {
    case "github":
    case "bitbucket":
    case "azure_devops":
      // lane-census: scope=ci_run,pr service=github_actions,github,bitbucket,azure_devops
      return isRepoOf(item.service, metadata["repo"], urn);
    case "gitlab":
      // lane-census: scope=ci_run,pr service=gitlab
      return metadata["project"] === urn.providerId || metadata["repo"] === urn.providerId;
    case "jenkins":
      // lane-census: scope=ci_run service=jenkins
      return metadata["jobName"] === urn.providerId;
    case "circleci":
      return externalId.includes(urn.providerId);
  }
}

/**
 * A `ci_run` row's head commit: canonical `head_sha`, else the raw `headSha` key, but only on a
 * row written before A1 (no `meta_v`). A versioned row without `head_sha` has none.
 */
// lane-census: scope=ci_run
export function ciRunHeadSha(meta: Record<string, unknown> | null): string | null {
  if (meta === null) return null;
  const canonical = meta["head_sha"];
  if (typeof canonical === "string") return canonical;
  const raw = meta["headSha"];
  return typeof raw === "string" && meta["meta_v"] === undefined ? raw : null;
}

type StoredRow = {
  id: string;
  service: string;
  external_id: string;
  title: string;
  modified_at: number;
  metadata: string | null;
  address: string | null;
  resolve_key: string | null;
};

type Annotation = {
  readonly deploy: Deploy;
  readonly provider: string;
  readonly runId: string | null;
  readonly address: string | null;
};

const addressOf = (row: Pick<StoredRow, "resolve_key" | "address">): string | null =>
  row.resolve_key ?? (row.address === null ? null : canonicalizeUrl(row.address));

/** A build that checks a pull request runs the pipeline of a deployment and deploys nothing. */
// lane-census: scope=ci_run service=azure_devops
export const checksPullRequest = (service: string, metadata: Record<string, unknown>): boolean =>
  service === "azure_devops" && metadata["reason"] === "pullRequest";

// lane-census: scope=ci_run
function selectCiRuns(db: Database, cfg: ServiceConfig, lo: number, hi: number): CiRun[] {
  const ciServices = distinctCiServiceColumns(cfg.repos);
  if (ciServices.length === 0) return [];
  const rows = db
    .query(
      `SELECT id, service, external_id, title, modified_at, metadata, resolve_key,
              COALESCE(canonical_url, url) AS address
       FROM item
       WHERE service IN (${ciServices.map(() => "?").join(",")})
         AND type = 'ci_run'
         AND modified_at >= ?
         AND modified_at <= ?`,
    )
    .all(...ciServices, lo, hi) as StoredRow[];
  const out: CiRun[] = [];
  for (const row of rows) {
    if (!cfg.deployWorkflowPattern.test(row.title)) continue;
    const meta = row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : null;
    if (meta?.["conclusion"] !== "success" || checksPullRequest(row.service, meta)) continue;
    const item = { service: row.service, externalId: row.external_id, metadata: meta };
    if (!cfg.repos.some((u) => repoLikeMatchesUrn(item, u))) continue;
    // lane-census: scope=ci_run service=github_actions,azure_devops
    const repo = meta["repo"];
    out.push({
      deploy: {
        id: row.id,
        startedAt: row.modified_at,
        at: row.modified_at,
        sha: ciRunHeadSha(meta)?.toLowerCase() ?? null,
        outcome: "success",
        source: "ci",
      },
      service: row.service,
      externalId: row.external_id,
      address: addressOf(row),
      repo: typeof repo === "string" ? repo : null,
    });
  }
  return out;
}

type AnnotationRow = Pick<StoredRow, "id" | "metadata" | "address" | "resolve_key"> & {
  provider: string;
  sha: string;
  started_at_ms: number;
  at: number;
  conclusion: "success" | "failure";
};

// lane-census: scope=deployment
function selectAnnotations(db: Database, cfg: ServiceConfig, lo: number, hi: number): Annotation[] {
  if (cfg.deployEnvironments.length === 0) return [];
  const rows = db
    .query(
      `SELECT i.id AS id, i.metadata AS metadata, i.resolve_key AS resolve_key,
              COALESCE(i.canonical_url, i.url) AS address,
              d.provider AS provider, d.sha AS sha, d.started_at_ms AS started_at_ms,
              COALESCE(d.finished_at_ms, d.started_at_ms) AS at, d.conclusion AS conclusion
       FROM deployment_items d
       JOIN item i ON i.id = d.id
       WHERE i.type = 'deployment'
         AND d.nimbus_service_id = ?
         AND d.environment IN (${cfg.deployEnvironments.map(() => "?").join(",")})
         AND d.conclusion IN ('success', 'failure')
         AND COALESCE(d.finished_at_ms, d.started_at_ms) >= ?
         AND COALESCE(d.finished_at_ms, d.started_at_ms) <= ?
       ORDER BY at ASC, i.id ASC`,
    )
    .all(cfg.serviceId, ...cfg.deployEnvironments, lo, hi) as AnnotationRow[];
  return rows.map((row) => {
    const meta = parseJsonObject(row.metadata) ?? {};
    const runId = meta["run_id"];
    return {
      deploy: {
        id: row.id,
        startedAt: row.started_at_ms,
        at: row.at,
        sha: row.sha.toLowerCase(),
        outcome: row.conclusion,
        source: "annotation",
      },
      provider: row.provider,
      runId: typeof runId === "string" && RUN_ID_PATTERN.test(runId) ? runId : null,
      address: addressOf(row),
    };
  });
}

/** The CI service an annotation's provider writes to; undefined for one that names none (`other`). */
function ciServiceOf(provider: string): string | undefined {
  const known = CI_BY_PROVIDER[provider]?.service;
  if (known !== undefined) return known;
  return provider === "jenkins" || provider === "bitbucket" ? provider : undefined;
}

type MatchRule = (a: Annotation, rollouts: ReadonlySet<Rollout>) => Rollout | undefined;

/** An annotation that describes one of two joined runs describes the deployment. */
const withRun = (
  rollouts: ReadonlySet<Rollout>,
  matches: (run: CiRun) => boolean,
): Rollout | undefined => [...rollouts].find((rollout) => rollout.some(matches));

const byRunId: MatchRule = (a, rollouts) => {
  const ci = RUN_ID_PROVIDERS.has(a.provider) ? CI_BY_PROVIDER[a.provider] : undefined;
  if (ci === undefined || a.runId === null) return undefined;
  const token = ci.token(a.runId);
  return withRun(rollouts, (r) => r.service === ci.service && r.externalId.endsWith(token));
};

const byAddress: MatchRule = (a, rollouts) =>
  a.address === null ? undefined : withRun(rollouts, (r) => r.address === a.address);

/** The nearest run of the same commit, at most a day away: the commit may have been deployed before. */
const byCommit: MatchRule = (a, rollouts) => {
  const sha = a.deploy.sha;
  if (sha === null) return undefined;
  const service = ciServiceOf(a.provider);
  let best: Rollout | undefined;
  let bestDistance = DAY_MS;
  for (const { rollout, r } of [...rollouts].flatMap((o) => o.map((r) => ({ rollout: o, r })))) {
    if (service !== undefined && r.service !== service) continue;
    const distance = Math.abs(r.deploy.startedAt - a.deploy.startedAt);
    if (r.deploy.sha?.startsWith(sha) !== true || distance > bestDistance) continue;
    if (best !== undefined && distance === bestDistance) continue;
    best = rollout;
    bestDistance = distance;
  }
  return best;
};

/**
 * The rollouts no annotation describes, each by its earlier run. The two runs of one deployment are joined first: an
 * annotation that finds either takes both, and none is left over to count again. Each rollout is taken once. The surest
 * rule goes over ALL annotations first, so a commit-only one cannot take the run another names exactly.
 */
function unannotatedRuns(annotations: readonly Annotation[], ciRuns: readonly CiRun[]): CiRun[] {
  const rollouts = new Set(rolloutsOf(ciRuns));
  const open = new Set(annotations);
  for (const rule of [byRunId, byAddress, byCommit]) {
    for (const a of open) {
      const rollout = rule(a, rollouts);
      if (rollout === undefined) continue;
      rollouts.delete(rollout);
      open.delete(a);
    }
  }
  return [...rollouts].map(([run]) => run);
}

/**
 * Every finished production deploy in the window, oldest first, each once. A deploy both annotated and seen as a
 * CI run is the annotation. They are matched over a day more on each side, so a pair across the edge still matches.
 */
export function selectDeployments(
  db: Database,
  cfg: ServiceConfig,
  nowMs: number,
  sinceMs: number,
): Deploy[] {
  const lo = nowMs - sinceMs;
  const inWindow = ({ deploy }: { deploy: Deploy }) => deploy.at >= lo && deploy.at <= nowMs;
  const annotations = selectAnnotations(db, cfg, lo - DAY_MS, nowMs + DAY_MS);
  const runs = selectCiRuns(db, cfg, lo - DAY_MS, nowMs + DAY_MS);
  const counted = annotations.filter(inWindow);
  // A Jenkins run carries no commit, so most of its annotated runs cannot be matched: counting the rest twice is worse.
  const ci = unannotatedRuns(annotations, runs).filter(
    (r) => inWindow(r) && (counted.length === 0 || r.service !== "jenkins"),
  );
  return [...counted, ...ci].map((d) => d.deploy).sort((a, b) => a.at - b.at);
}
