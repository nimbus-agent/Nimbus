// What `nimbus posture` reads (Phase 12 Wave 2): open Wiz issues, the checks of indexed Kubernetes Deployments and open
// Trivy misconfigurations, plus what is known about how completely each was read. Local index only.

import type { Database } from "bun:sqlite";

import { getConnectorHealth } from "../../connectors/health.ts";
import { decodeTrivyRepoReads } from "../../connectors/trivy/trivy-read-repos.ts";
import { asRecord, stringField } from "../../connectors/unknown-record.ts";
import { wizOpenIssuesTruncated } from "../../connectors/wiz-sync.ts";
import { isConnectorConnected } from "../../db/connector-connected.ts";
import type { FindingSeverity } from "../../security/findings/normalize.ts";
import type {
  PostureFinding,
  PostureScope,
  PostureSource,
  PostureSourceState,
} from "./posture-types.ts";

type Meta = Record<string, unknown>;

export function metaOf(raw: string | null): Meta {
  try {
    return asRecord(JSON.parse(raw ?? "{}")) ?? {};
  } catch {
    return {};
  }
}

export const text = (m: Meta, key: string): string | null => {
  const v = stringField(m, key);
  return v === undefined || v === "" ? null : v;
};

const list = (m: Meta, key: string): string[] => {
  const v = m[key];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : [];
};

type WizRow = {
  item_id: string;
  severity: FindingSeverity;
  first_seen: number;
  title: string;
  metadata: string | null;
};

export const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

// lane-census: scope=issue service=wiz
function wizAccounts(db: Database): { id: string | null; name: string | null }[] {
  const rows = db
    .query(
      `SELECT DISTINCT json_extract(metadata, '$.account_id') AS id, json_extract(metadata, '$.account_name') AS name
         FROM item WHERE service = 'wiz' AND type = 'issue' AND json_valid(metadata)`,
    )
    .all() as { id: unknown; name: unknown }[];
  return rows.map((r) => ({ id: str(r.id), name: str(r.name) }));
}

/** GuardDuty knows an account only by its number. */
// lane-census: scope=threat service=guardduty
function guarddutyAccounts(db: Database): { id: string | null; name: null }[] {
  const rows = db
    .query(
      `SELECT DISTINCT json_extract(metadata, '$.account_id') AS id
         FROM item WHERE service = 'guardduty' AND type = 'threat' AND json_valid(metadata)`,
    )
    .all() as { id: unknown }[];
  return rows.map((r) => ({ id: str(r.id), name: null }));
}

// lane-census: scope=finding service=securityhub
function hubAccounts(db: Database): { id: string | null; name: string | null }[] {
  const rows = db
    .query(
      `SELECT DISTINCT json_extract(metadata, '$.account_id') AS id, json_extract(metadata, '$.account_name') AS name
         FROM item WHERE service = 'securityhub' AND type = 'finding' AND json_valid(metadata)`,
    )
    .all() as { id: unknown; name: unknown }[];
  return rows.map((r) => ({ id: str(r.id), name: str(r.name) }));
}

/** Every account on an indexed Wiz issue, Security Hub finding or GuardDuty threat, open or not: it can be asked for after its last one closed. */
export function indexedAccounts(db: Database): { id: string | null; name: string | null }[] {
  return [...wizAccounts(db), ...hubAccounts(db), ...guarddutyAccounts(db)].filter(
    (r) => r.id !== null || r.name !== null,
  );
}

/** The context names stored on indexed workloads (one, unless the connector was just pointed elsewhere). */
export function indexedClusters(db: Database): string[] {
  const rows = db
    .query(
      `SELECT DISTINCT json_extract(metadata, '$.context') AS context
         FROM item WHERE service = 'kubernetes' AND type = 'k8s_workload' AND json_valid(metadata)`,
    )
    .all() as { context: unknown }[];
  return rows.flatMap((r) =>
    typeof r.context === "string" && r.context !== "" ? [r.context] : [],
  );
}

export type CloudMatch = "in" | "out" | "unplaced";

/** A matcher for the scope's cloud filter. `unplaced`: not matched, and without a field the filter needs. */
function cloudMatcher(cloud: PostureScope["cloud"]): (m: Meta) => CloudMatch {
  if (cloud === "all") return () => "in";
  if (cloud === "none") return () => "out";
  const fold = (s: string): string => (cloud.exact ? s : s.toLowerCase());
  const accounts = new Set(cloud.accounts.map(fold));
  const projects = new Set(cloud.projects.map(fold));
  return (m) => {
    const account = [text(m, "account_id"), text(m, "account_name")].filter((v) => v !== null);
    const own = [...list(m, "project_ids"), ...list(m, "project_names")];
    if (account.some((a) => accounts.has(fold(a)))) return "in";
    if (own.some((p) => projects.has(fold(p)))) return "in";
    const lacksAccount = accounts.size > 0 && account.length === 0;
    const lacksProject = projects.size > 0 && own.length === 0;
    return lacksAccount || lacksProject ? "unplaced" : "out";
  };
}

function wizFinding(r: WizRow, m: Meta): PostureFinding {
  const account = text(m, "account_name") ?? text(m, "account_id") ?? "account not known";
  const region = text(m, "region");
  return {
    lane: text(m, "type") === "THREAT_DETECTION" ? "runtime" : "cloud",
    source: "wiz",
    id: r.item_id,
    title: r.title,
    severity: r.severity,
    firstSeen: r.first_seen,
    resource: text(m, "entity_name") ?? text(m, "entity_id") ?? "resource not named",
    place: region === null ? account : `${account}, ${region}`,
    wizType: text(m, "type"),
    businessImpact: text(m, "business_impact"),
    serviceTag: text(m, "resource_service"),
    repo: null,
  };
}

export function readWiz(
  db: Database,
  scope: PostureScope,
): { findings: PostureFinding[]; unplaced: number } {
  if (scope.cloud === "none") return { findings: [], unplaced: 0 };
  const rows = db
    .query(
      `SELECT f.item_id, f.severity, f.first_seen, i.title, i.metadata
         FROM security_finding f JOIN item i ON i.id = f.item_id
        WHERE f.source = 'wiz' AND f.status = 'open'`,
    )
    .all() as WizRow[];
  const match = cloudMatcher(scope.cloud);
  const findings: PostureFinding[] = [];
  let unplaced = 0;
  for (const r of rows) {
    const m = metaOf(r.metadata);
    const where = match(m);
    if (where === "in") findings.push(wizFinding(r, m));
    else if (where === "unplaced") unplaced += 1;
  }
  return { findings, unplaced };
}

/** The checks `connectors/kubernetes-workload-checks.ts` stores, with what each is worth and how it reads. */
const CHECKS: ReadonlyMap<string, readonly [FindingSeverity, string]> = new Map([
  ["privileged-container", ["high", "Runs a privileged container"]],
  ["host-pid", ["high", "Shares the host's process namespace"]],
  ["sys-admin-capability", ["high", "Adds the SYS_ADMIN capability"]],
  ["host-network", ["medium", "Uses the host's network"]],
  ["host-path-volume", ["medium", "Mounts a path of the host"]],
  ["runs-as-root", ["low", "Runs as root"]],
]);

export function readWorkloads(
  db: Database,
  scope: PostureScope,
): { findings: PostureFinding[]; unchecked: number } {
  if (!scope.cluster) return { findings: [], unchecked: 0 };
  const rows = db
    .query(
      `SELECT id, title, modified_at, metadata FROM item
        WHERE service = 'kubernetes' AND type = 'k8s_workload'`,
    )
    .all() as { id: string; title: string; modified_at: number; metadata: string | null }[];
  const findings: PostureFinding[] = [];
  let unchecked = 0;
  for (const r of rows) {
    const m = metaOf(r.metadata);
    const context = text(m, "context");
    // A cluster asked for by name: the index can still hold workloads of the one connected before it.
    if (scope.kind === "cluster" && context !== null && context !== scope.name) continue;
    if (!Array.isArray(m["checks"])) unchecked += 1;
    for (const check of list(m, "checks")) {
      const known = CHECKS.get(check);
      if (known === undefined) continue;
      findings.push({
        lane: "runtime",
        source: "kubernetes",
        id: `${r.id}#${check}`,
        title: known[1],
        severity: known[0],
        firstSeen: r.modified_at,
        resource: r.title,
        place: context ?? "the connected cluster",
        wizType: null,
        businessImpact: null,
        serviceTag: text(m, "service_label"),
        repo: null,
      });
    }
  }
  return { findings, unchecked };
}

/** The wanted repositories the last pass did not read whole. Several clones of one count only when each was. */
function reposNotRead(
  db: Database,
  repos: readonly string[],
  repoOf: (urn: string | null, projectRef: string | null) => string | undefined,
): string[] {
  const whole = new Map<string, boolean>();
  for (const read of decodeTrivyRepoReads(pausedOrCursor(db, "trivy").cursor)) {
    const local = read.name.startsWith("trivy:");
    const repo = repoOf(local ? null : read.name, local ? read.name : null);
    if (repo !== undefined) whole.set(repo, read.whole && whole.get(repo) !== false);
  }
  return repos.filter((r) => whole.get(r) !== true);
}

export function readTrivy(
  db: Database,
  scope: PostureScope,
  projectRepos: Readonly<Record<string, string>>,
): { findings: PostureFinding[]; unplaced: number; reposNotRead: string[] } {
  if (scope.repos.length === 0) return { findings: [], unplaced: 0, reposNotRead: [] };
  const rows = db
    .query(
      `SELECT f.item_id, f.severity, f.first_seen, f.repo_urn, f.project_ref, f.file_path, i.title
         FROM security_finding f JOIN item i ON i.id = f.item_id
        WHERE f.source = 'trivy' AND f.kind = 'misconfig' AND f.status = 'open'`,
    )
    .all() as {
    item_id: string;
    severity: FindingSeverity;
    first_seen: number;
    repo_urn: string | null;
    project_ref: string | null;
    file_path: string | null;
    title: string;
  }[];
  const wanted = new Set(scope.repos);
  const repoOf = (urn: string | null, projectRef: string | null): string | undefined => {
    const mapped =
      projectRef !== null && Object.hasOwn(projectRepos, projectRef)
        ? projectRepos[projectRef]
        : undefined;
    return (urn ?? mapped)?.toLowerCase();
  };
  const findings: PostureFinding[] = [];
  let unplaced = 0;
  for (const r of rows) {
    const repo = repoOf(r.repo_urn, r.project_ref);
    if (repo === undefined) unplaced += 1;
    if (repo === undefined || !wanted.has(repo)) continue;
    findings.push({
      lane: "iac",
      source: "trivy",
      id: r.item_id,
      title: r.title,
      severity: r.severity,
      firstSeen: r.first_seen,
      resource: r.file_path ?? "file not named",
      place: repo,
      wizType: null,
      businessImpact: null,
      serviceTag: null,
      repo,
    });
  }
  return { findings, unplaced, reposNotRead: reposNotRead(db, scope.repos, repoOf) };
}

export function pausedOrCursor(
  db: Database,
  service: string,
): { paused: boolean; cursor: string | null } {
  const row = db
    .query("SELECT paused, cursor FROM scheduler_state WHERE service_id = ?")
    .get(service) as { paused: number; cursor: string | null } | null;
  return { paused: row?.paused === 1, cursor: row?.cursor ?? null };
}

/** From the connector's health, not from its last sync time alone: a run that did nothing refreshes that too. */
export function connectorState(
  db: Database,
  service: string,
): { state: PostureSourceState; lastSyncMs: number | null } {
  const health = getConnectorHealth(db, service);
  const lastSyncMs = health.lastSuccessfulSync?.getTime() ?? null;
  const at = (state: PostureSourceState) => ({ state, lastSyncMs });
  if (!isConnectorConnected(db, service)) return at("not_connected");
  if (health.state === "paused" || pausedOrCursor(db, service).paused) return at("paused");
  if (health.state === "unauthenticated") return at("unauthenticated");
  if (health.state !== "healthy") return at("failing");
  return at(lastSyncMs === null ? "never_synced" : "ok");
}

export function sourceState(
  db: Database,
  source: Exclude<PostureSource, "guardduty" | "securityhub">,
  trivyEnabled: boolean,
): { state: PostureSourceState; lastSyncMs: number | null } {
  const known = connectorState(db, source);
  // Trivy registers only while it is switched on, and its health row outlives being switched off.
  return source === "trivy" && !trivyEnabled ? { ...known, state: "off" } : known;
}

export function wizOpenWalk(db: Database): "cut" | "whole" | "unknown" {
  const cut = wizOpenIssuesTruncated(pausedOrCursor(db, "wiz").cursor);
  if (cut === undefined) return "unknown";
  return cut ? "cut" : "whole";
}
