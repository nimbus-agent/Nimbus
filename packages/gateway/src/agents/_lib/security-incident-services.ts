// Which services a security incident is about, and what is known of them now: open Wiz issues on their resources and
// recent deployments while they have open vulnerabilities (Phase 12 Wave 3). Local index only.

import type { Database } from "bun:sqlite";

import { getByTriggerItem, type RecordRow } from "../../incident/incident-store.ts";
import { listFindingGroups } from "../../security/findings/finding-query.ts";
import { type FindingSeverity, forgeRepoUrns } from "../../security/findings/normalize.ts";
import { sourceLabel } from "../../security/findings/rank.ts";
import type { ServiceView } from "../../servicecatalog/service-view.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { githubAlertsRead } from "./github-alert-coverage.ts";
import { connectorState } from "./posture-sources.ts";
import { hardenedPlain } from "./render.ts";
import { projectedSources } from "./security-coverage.ts";
import { withoutLiveLinks } from "./security-incident-indicators.ts";
import type {
  AffectedServiceRow,
  DeployRow,
  ExposedRow,
  IncidentSubject,
  SecurityIncidentBrief,
  ServicesState,
} from "./security-incident-types.ts";

const NAME_MAX = 128;
const OWNERS_SHOWN = 5;
// The links are taken last, after `hardenedPlain` has dropped what could hide a scheme from the match.
const plain = (s: string, max = NAME_MAX): string => withoutLiveLinks(hardenedPlain(s, max));

/** A `[ci.service.*]` declaration, as far as this brief needs it. */
export interface DeclaredService {
  readonly id: string;
  readonly pagerdutyServices: readonly string[];
}

export interface AffectedServices {
  readonly state: ServicesState;
  /** Ids as the catalog has them, not hardened. */
  readonly ids: readonly string[];
  readonly repos: readonly string[];
  readonly rows: readonly AffectedServiceRow[];
  readonly unmatched: readonly string[];
}

/** Name of a service or id the source gives, with the services it stands for. */
type Named = { readonly name: string; readonly ids: readonly string[] };

const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

const byName = (views: readonly ServiceView[], name: string): Named => ({
  name,
  ids: views.filter((v) => v.id.toLowerCase() === name.toLowerCase()).map((v) => v.id),
});

function repoOfFinding(
  db: Database,
  itemId: string,
  projectRepos: Readonly<Record<string, string>>,
): string | null {
  const row = db
    .query("SELECT repo_urn, project_ref FROM security_finding WHERE item_id = ?")
    .get(itemId) as { repo_urn: string | null; project_ref: string | null } | null;
  if (row === null) return null;
  const ref = row.project_ref;
  const mapped = ref !== null && Object.hasOwn(projectRepos, ref) ? projectRepos[ref] : undefined;
  return (row.repo_urn ?? mapped)?.toLowerCase() ?? null;
}

function namedBy(
  db: Database,
  subject: IncidentSubject,
  views: readonly ServiceView[],
  declared: readonly DeclaredService[],
  projectRepos: Readonly<Record<string, string>>,
  record: RecordRow | null,
): Named[] {
  const { metadata } = subject;
  if (subject.source === "firehydrant") {
    // lane-census: scope=response_incident service=firehydrant
    const names = metadata["services"];
    return (Array.isArray(names) ? names : [])
      .flatMap((n) => text(n) ?? [])
      .map((n) => byName(views, n));
  }
  if (subject.source === "pagerduty") {
    // lane-census: scope=incident service=pagerduty
    const id = text(metadata["pagerduty_service_id"]);
    if (id === null) return [];
    const ids = declared.filter((d) => d.pagerdutyServices.includes(id)).map((d) => d.id);
    return [{ name: `PagerDuty service ${id}`, ids }];
  }
  if (subject.source === "jira") {
    return record?.service == null ? [] : [byName(views, record.service)];
  }
  const out: Named[] = [];
  // lane-census: scope=issue,threat service=wiz,guardduty
  const tag = text(metadata["resource_service"]);
  if (tag !== null) out.push(byName(views, tag));
  const repo = repoOfFinding(db, subject.ref, projectRepos);
  if (repo !== null) {
    const ids = views.filter((v) => forgeRepoUrns(v.repos).includes(repo)).map((v) => v.id);
    out.push({ name: repo, ids });
  }
  return out;
}

export function affectedServices(
  db: Database,
  subject: IncidentSubject,
  views: readonly ServiceView[],
  declared: readonly DeclaredService[],
  projectRepos: Readonly<Record<string, string>>,
): AffectedServices {
  const none = { ids: [], repos: [], rows: [], unmatched: [] };
  if (subject.source === "okta") return { state: "source_has_none", ...none };
  const record = getByTriggerItem(db, subject.ref);
  const named = namedBy(db, subject, views, declared, projectRepos, record);
  if (named.length === 0) return { state: "none_named", ...none };
  const ids = [...new Set(named.flatMap((n) => n.ids))].sort(codeUnitCompare);
  const unmatched = named.filter((n) => n.ids.length === 0).map((n) => plain(n.name));
  const viewOf = new Map(views.map((v) => [v.id, v]));
  return {
    state: ids.length === 0 ? "none_matched" : "known",
    ids,
    repos: forgeRepoUrns(ids.flatMap((id) => viewOf.get(id)?.repos ?? [])),
    rows: ids.map((id) => ({
      id: plain(id),
      owners: (viewOf.get(id)?.owners ?? []).slice(0, OWNERS_SHOWN).map((o) => plain(o.value)),
    })),
    unmatched,
  };
}

const EXPOSED_KINDS: ReadonlyMap<string, ExposedRow["kind"]> = new Map([
  ["TOXIC_COMBINATION", "toxic combination"],
  ["THREAT_DETECTION", "threat"],
]);

/** Open Wiz issues of those kinds whose resource carries the tag of one of the services, the worst first. */
export function exposedEndpoints(
  db: Database,
  services: AffectedServices,
  subject: IncidentSubject,
): ExposedRow[] {
  if (services.ids.length === 0) return [];
  const wanted = new Map(services.ids.map((id) => [id.toLowerCase(), id]));
  // lane-census: scope=issue service=wiz
  const rows = db
    .query(
      `SELECT f.item_id, f.severity, i.title,
              json_extract(i.metadata, '$.type') AS kind,
              json_extract(i.metadata, '$.resource_service') AS tag,
              COALESCE(json_extract(i.metadata, '$.entity_name'), json_extract(i.metadata, '$.entity_id')) AS resource
         FROM security_finding f JOIN item i ON i.id = f.item_id
        WHERE f.source = 'wiz' AND f.status = 'open' AND json_valid(i.metadata)
        ORDER BY CASE f.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2
                 WHEN 'low' THEN 3 ELSE 4 END, f.item_id`,
    )
    .all() as {
    item_id: string;
    severity: FindingSeverity;
    title: string;
    kind: unknown;
    tag: unknown;
    resource: unknown;
  }[];
  return rows.flatMap((r) => {
    const kind = EXPOSED_KINDS.get(String(r.kind));
    const service = typeof r.tag === "string" ? wanted.get(r.tag.toLowerCase()) : undefined;
    if (kind === undefined || service === undefined || r.item_id === subject.ref) return [];
    return [
      {
        id: plain(r.item_id, 256),
        title: plain(r.title, 200),
        severity: r.severity,
        kind,
        resource: plain(text(r.resource) ?? "resource not named"),
        service: plain(service),
      },
    ];
  });
}

/** Open critical and high findings in `repos` now, a finding two scanners report counted once. */
export function openRiskOf(
  db: Database,
  repos: readonly string[],
  projectRepos: Readonly<Record<string, string>>,
): { critical: number; high: number } {
  if (repos.length === 0) return { critical: 0, high: 0 };
  const groups = listFindingGroups(db, { projectRepos, repoUrns: repos });
  const of = (severity: FindingSeverity): number =>
    groups.filter((g) => g.severity === severity).length;
  return { critical: of("critical"), high: of("high") };
}

/** What the deployments were checked with: an empty list says nothing where nothing was read. */
export function deployCheckOf(
  db: Database,
  services: AffectedServices,
  window: { readonly from: number; readonly to: number },
  nowMs?: number,
): SecurityIncidentBrief["deployCheck"] {
  const query = db.query(
    `SELECT COUNT(*) AS n FROM deployment_items
      WHERE nimbus_service_id = ? AND started_at_ms BETWEEN ? AND ?`,
  );
  const deployments = services.ids.reduce(
    (sum, id) => sum + (query.get(id, window.from, window.to) as { n: number }).n,
    0,
  );
  const read: string[] = [];
  const unread: string[] = [];
  for (const source of projectedSources()) {
    // Security Hub names no repository, so it can say nothing about what a deployment brought.
    if (source === "securityhub") continue;
    const { state } = connectorState(db, source);
    if (state === "not_connected") continue;
    // Of GitHub's own alerts it is known which repositories were read: a healthy sync alone does not say it.
    const own = source === "github_security" ? githubAlertsRead(db, services.repos, nowMs) : true;
    if (own === null) continue;
    (state === "ok" && own ? read : unread).push(sourceLabel(source));
  }
  return { deployments, read, unread };
}

/** Deployments of the services in the window, the newest first, of those with an open critical or high finding now. */
export function riskyDeploys(
  db: Database,
  services: AffectedServices,
  views: readonly ServiceView[],
  projectRepos: Readonly<Record<string, string>>,
  window: { readonly from: number; readonly to: number },
): DeployRow[] {
  const out: (DeployRow & { readonly key: string })[] = [];
  const query = db.query(
    `SELECT id, environment, sha, started_at_ms, conclusion FROM deployment_items
      WHERE nimbus_service_id = ? AND started_at_ms BETWEEN ? AND ?`,
  );
  for (const id of services.ids) {
    const deploys = query.all(id, window.from, window.to) as {
      id: string;
      environment: string;
      sha: string;
      started_at_ms: number;
      conclusion: string;
    }[];
    if (deploys.length === 0) continue;
    const repos = forgeRepoUrns(views.find((v) => v.id === id)?.repos ?? []);
    const risk = openRiskOf(db, repos, projectRepos);
    if (risk.critical + risk.high === 0) continue;
    for (const d of deploys) {
      out.push({
        key: d.id,
        service: plain(id),
        environment: plain(d.environment),
        sha: plain(d.sha.slice(0, 12)),
        startedAt: d.started_at_ms,
        conclusion: plain(d.conclusion),
        ...risk,
      });
    }
  }
  out.sort((a, b) => b.startedAt - a.startedAt || codeUnitCompare(a.key, b.key));
  return out.map(({ key: _, ...row }) => row);
}
