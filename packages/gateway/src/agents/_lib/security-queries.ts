import type { Database } from "bun:sqlite";
import type { GapNote } from "@nimbus-dev/sdk";

import { CONNECTOR_VAULT_SECRET_KEYS } from "../../connectors/connector-secrets-manifest.ts";
import { graphRootsForRepo } from "../../debt/debt-evidence.ts";
import { findFileEntity, ownersOf } from "../../ownership/ownership-store.ts";
import { listFindingGroups, SEVERITY_RANK } from "../../security/findings/finding-query.ts";
import {
  type FindingSeverity,
  forgeRepoUrns,
  parseForgeRepoUrn,
} from "../../security/findings/normalize.ts";
import { type RankedGroup, rankGroups, sourceLabel } from "../../security/findings/rank.ts";
import { filterServiceViews, type ServiceView } from "../../servicecatalog/service-view.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { type AwsSecuritySetting, awsCoverage } from "./aws-security-coverage.ts";
import { type GithubAlertCoverage, githubAlertCoverage } from "./github-alert-coverage.ts";
import { githubAlertGaps } from "./github-alert-words.ts";
import { metaOf, str } from "./posture-sources.ts";
import { hardenedPlain, stripLineStructureChars } from "./render.ts";
import {
  azureRepoGaps,
  coverageGaps,
  invalidRepoGaps,
  projectedSources,
  reposWithoutFindings,
  securityHubGaps,
  sourceCoverage,
} from "./security-coverage.ts";
import type {
  SecurityBrief,
  SecurityFindingLine,
  SecurityInput,
  SecurityScope,
} from "./security-types.ts";
import { type HubCoverage, SECURITY_HUB } from "./securityhub-coverage.ts";

export const DEFAULT_SECURITY_LIMIT = 20;
const TITLE_MAX = 120;
// Identifiers are capped at the IPC param limit so two long ids never collapse to one label.
const ID_MAX = 256;
const plain = (s: string): string => hardenedPlain(s, ID_MAX);
const TITLE_CHUNK = 500;

type Resolved =
  { ok: true; scope: SecurityScope; repos: readonly string[] } | { ok: false; message: string };

const fail = (message: string): Resolved => ({ ok: false, message });

/** The scanners and every registered connector id: a name the caller may mean as a connector, not a service. */
function connectorIds(): ReadonlySet<string> {
  return new Set([...projectedSources(), ...Object.keys(CONNECTOR_VAULT_SECRET_KEYS)]);
}

function connectorHint(value: string): string {
  if (!connectorIds().has(value.toLowerCase())) return "";
  const id = plain(value);
  return `; \`${id}\` is a connector; to filter a scan by connector use \`nimbus security scan --service ${id}\``;
}

function findService(views: readonly ServiceView[], id: string): ServiceView | "ambiguous" | null {
  const exact = views.find((v) => v.id === id);
  if (exact !== undefined) return exact;
  const folded = views.filter((v) => v.id.toLowerCase() === id.toLowerCase());
  if (folded.length > 1) return "ambiguous";
  return folded[0] ?? null;
}

const BARE_OWNER_NAME = /^[^:/]+\/[^:/]+$/;

/** `<forge>:<owner>/<repo>`, or `owner/name` meaning `github:owner/name`; null when neither validates. */
function repoUrnOf(raw: string): string | null {
  if (raw.includes(":")) return parseForgeRepoUrn(raw);
  return BARE_OWNER_NAME.test(raw) ? parseForgeRepoUrn(`github:${raw}`) : null;
}

/**
 * A view's valid repo URNs, lower-cased; an invalid one is skipped (see `invalidRepoGaps`). Through
 * `forgeRepoUrns` (Phase 12 slice 9, shared with the excellence lane) they also come deduplicated and
 * sorted. The brief's output is unchanged: every caller already put them through a `Set` (and the
 * scopes a `codeUnitCompare` sort), and `claimantsByRepo` is only read by key, its per-repo lists
 * still in view order.
 */
function repoUrnsOf(view: ServiceView): string[] {
  return forgeRepoUrns(view.repos);
}

function serviceScope(views: readonly ServiceView[], id: string): Resolved | null {
  const found = findService(views, id);
  if (found === "ambiguous") {
    return fail(`service '${plain(id)}' matches more than one service by case; use the exact id`);
  }
  if (found === null) return null;
  const repos = [...new Set(repoUrnsOf(found))].sort(codeUnitCompare);
  return { ok: true, scope: { kind: "service", serviceId: plain(found.id) }, repos };
}

function repoScope(raw: string): Resolved {
  const urn = repoUrnOf(raw);
  if (urn === null) {
    return fail(
      `'${plain(raw)}' is not a repository; use <forge>:<owner>/<repo> (github, gitlab or bitbucket) or owner/name`,
    );
  }
  return { ok: true, scope: { kind: "repo", repoUrn: plain(urn) }, repos: [urn] };
}

function teamScope(views: readonly ServiceView[], team: string): Resolved {
  const owned = filterServiceViews(views, { ownedBy: team });
  if (owned.length === 0) return fail(`no service is owned by team '${plain(team)}'`);
  const repos = [...new Set(owned.flatMap(repoUrnsOf))].sort(codeUnitCompare);
  return { ok: true, scope: { kind: "team", team: plain(team) }, repos };
}

/**
 * A bare target is a service id first (exact, then the one case-insensitive match), else a repo.
 * At most one of target, service, repo and team; none = the whole index.
 */
export function resolveSecurityScope(
  views: readonly ServiceView[],
  input: SecurityInput,
): Resolved {
  const given = [input.target, input.service, input.repo, input.team].filter(
    (v): v is string => v !== undefined,
  );
  if (given.length > 1) {
    return fail("give at most one of <target>, --service, --repo and --team");
  }
  const raw = given[0];
  if (raw === undefined) return { ok: true, scope: { kind: "all" }, repos: [] };
  const value = raw.trim();
  if (value === "") return fail("the target is empty");
  if (input.team !== undefined) return teamScope(views, value);
  if (input.repo !== undefined) return repoScope(value);
  const asService = serviceScope(views, value);
  if (asService !== null) return asService;
  if (input.service === undefined && (value.includes(":") || value.includes("/"))) {
    return repoScope(value);
  }
  const what = input.service === undefined ? "service or repository" : "service";
  return fail(`unknown ${what} '${plain(value)}'${connectorHint(value)}`);
}

function plural(n: number, unit: string): string {
  return `${String(n)} ${unit}${n === 1 ? "" : "s"}`;
}

/** `high · reported by Snyk + Trivy · open 64 days · known exploit · fix in 4.17.21` (hardened parts). */
export function reasonLine(r: RankedGroup): string {
  // GitHub gives a leaked secret no rating of its own.
  const ownRating = r.group.members.some(
    (m) => m.source === "github_security" && m.kind === "secret",
  );
  const parts: string[] = [
    ownRating ? `${r.group.severity} (Nimbus's rating)` : r.group.severity,
    `reported by ${r.group.sources.map(sourceLabel).join(" + ")}`,
    `open ${plural(r.daysOpen, "day")}`,
  ];
  if (r.exploit) parts.push("known exploit");
  if (r.fixedVersion !== null) parts.push(`fix in ${plain(r.fixedVersion)}`);
  return parts.join(" · ");
}

function titlesFor(db: Database, itemIds: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < itemIds.length; i += TITLE_CHUNK) {
    const chunk = itemIds.slice(i, i + TITLE_CHUNK);
    const rows = db
      .query(`SELECT id, title FROM item WHERE id IN (${chunk.map(() => "?").join(",")})`)
      .all(...chunk) as { id: string; title: string }[];
    for (const r of rows) out.set(r.id, r.title);
  }
  return out;
}

/** Where each of Security Hub's findings is: it names a resource, never a repository. */
// lane-census: scope=finding service=securityhub
function hubPlaces(db: Database, shown: readonly RankedGroup[]): Map<string, string> {
  const query = db.query<{ metadata: string | null }, [string]>(
    "SELECT metadata FROM item WHERE id = ? AND service = 'securityhub'",
  );
  const out = new Map<string, string>();
  for (const [first] of shown.map((r) => r.group.members)) {
    if (first?.source !== "securityhub") continue;
    const meta = metaOf(query.get(first.itemId)?.metadata ?? null);
    const parts = [
      str(meta["resource_name"]) ?? "resource not named",
      str(meta["account_name"]) ?? str(meta["account_id"]),
      str(meta["region"]),
    ];
    out.set(first.itemId, plain(parts.filter((p) => p !== null).join(", ")));
  }
  return out;
}

/** The top file owner from the ownership graph, through a local checkout of the repo; else null. */
function fileOwnerOf(
  db: Database,
  rootsByRepo: Map<string, string[]>,
  repoUrn: string | null,
  filePath: string | null,
): string | null {
  if (repoUrn === null || filePath === null) return null;
  let roots = rootsByRepo.get(repoUrn);
  if (roots === undefined) {
    roots = graphRootsForRepo(db, repoUrn);
    rootsByRepo.set(repoUrn, roots);
  }
  const rel = filePath.replaceAll("\\", "/").replace(/^(\.\/|\/)+/, "");
  for (const root of roots) {
    const entity = findFileEntity(db, root, rel);
    const top = entity === null ? undefined : ownersOf(db, entity.id)[0];
    if (top !== undefined) return plain(top.label);
  }
  return null;
}

type LineContext = {
  db: Database;
  titles: ReadonlyMap<string, string>;
  places: ReadonlyMap<string, string>;
  claimants: ReadonlyMap<string, readonly ServiceView[]>;
  rootsByRepo: Map<string, string[]>;
};

function toLine(r: RankedGroup, ctx: LineContext): SecurityFindingLine {
  const first = r.group.members[0];
  const repo = r.group.effectiveRepoUrn;
  const claim = repo === null ? [] : (ctx.claimants.get(repo) ?? []);
  const owners = [...new Set(claim.flatMap((v) => v.owners.map((o) => plain(o.value))))];
  const file = r.group.members.find((m) => m.filePath !== null);
  const title = first === undefined ? undefined : ctx.titles.get(first.itemId);
  const packageKey = r.group.members.find((m) => m.packageKey !== null)?.packageKey ?? null;
  return {
    // An opaque key for the later triage command, not display text; stripped so `--json` never prints a control or format character.
    groupKey: stripLineStructureChars(r.group.groupKey),
    itemIds: r.group.members.map((m) => stripLineStructureChars(m.itemId)),
    title: hardenedPlain(title ?? packageKey ?? first?.rule ?? "untitled finding", TITLE_MAX),
    severity: r.group.severity,
    kind: first?.kind ?? "vuln",
    sources: r.group.sources,
    score: r.score,
    reason: reasonLine(r),
    repoUrn: repo === null ? null : plain(repo),
    place: ctx.places.get(first?.itemId ?? "") ?? null,
    services: claim.map((v) => plain(v.id)),
    sharedRepo: claim.length > 1,
    owners,
    fileOwner: fileOwnerOf(ctx.db, ctx.rootsByRepo, repo, file?.filePath ?? null),
    packageKey: packageKey === null ? null : plain(packageKey),
    fixedVersion: r.fixedVersion === null ? null : plain(r.fixedVersion),
    status: r.status,
  };
}

function claimantsByRepo(views: readonly ServiceView[]): Map<string, ServiceView[]> {
  const out = new Map<string, ServiceView[]>();
  for (const v of views) {
    for (const repo of new Set(repoUrnsOf(v))) {
      const list = out.get(repo) ?? [];
      list.push(v);
      out.set(repo, list);
    }
  }
  return out;
}

/** Open groups by repo, and the ones on a repo no service claims. */
function attributionOf(
  open: readonly RankedGroup[],
  claimants: ReadonlyMap<string, readonly ServiceView[]>,
): SecurityBrief["attribution"] {
  const repos = new Set<string>();
  const unclaimedRepos = new Set<string>();
  let unclaimedFindings = 0;
  for (const r of open) {
    const repo = r.group.effectiveRepoUrn;
    if (repo === null) continue;
    repos.add(repo);
    if ((claimants.get(repo) ?? []).length > 0) continue;
    unclaimedRepos.add(repo);
    unclaimedFindings += 1;
  }
  return {
    openRepos: repos.size,
    unclaimed: { findings: unclaimedFindings, repos: unclaimedRepos.size },
  };
}

const isHubOnly = (r: RankedGroup): boolean => r.group.sources.every((s) => s === "securityhub");

/** Null when it is switched off and nothing of it is left in the index. */
function hubCoverageOf(db: Database, setting: AwsSecuritySetting, now: number): HubCoverage | null {
  const stored = db.query("SELECT 1 FROM security_finding WHERE source = 'securityhub' LIMIT 1");
  if (setting.kind === "off" && stored.get() === null) return null;
  return awsCoverage(db, SECURITY_HUB, setting, now);
}

function emptyCounts(): Record<FindingSeverity, number> {
  return { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
}

function byServiceCounts(
  open: readonly RankedGroup[],
  claimants: ReadonlyMap<string, readonly ServiceView[]>,
  inScope: (v: ServiceView) => boolean,
): SecurityBrief["byService"] {
  const scoped = new Map<string, boolean>();
  const by = new Map<string, Record<FindingSeverity, number>>();
  for (const r of open) {
    const repo = r.group.effectiveRepoUrn;
    for (const v of repo === null ? [] : (claimants.get(repo) ?? [])) {
      const counts = by.get(v.id) ?? emptyCounts();
      counts[r.group.severity] += 1;
      by.set(v.id, counts);
      scoped.set(v.id, inScope(v));
    }
  }
  return [...by.entries()]
    .sort(([a], [b]) => codeUnitCompare(a, b))
    .map(([serviceId, counts]) => ({
      serviceId: plain(serviceId),
      inScope: scoped.get(serviceId) === true,
      counts,
    }));
}

function shownGithubCoverage(
  db: Database,
  { scope, repos }: Extract<Resolved, { ok: true }>,
  now: number,
): GithubAlertCoverage | null {
  const found = githubAlertCoverage(db, scope.kind === "all" ? "all" : repos, now);
  if (found === null) return null;
  return { ...found, repos: found.repos.map((r) => ({ ...r, repoUrn: plain(r.repoUrn) })) };
}

/** What the catalog lacks for this target: repositories that cannot be read as one, or none at all. */
function scopeGaps(
  views: readonly ServiceView[],
  input: SecurityInput,
  { scope, repos }: Extract<Resolved, { ok: true }>,
): GapNote[] {
  if (scope.kind === "all") {
    return [...invalidRepoGaps(views, plain, true), ...azureRepoGaps(views, plain, true)];
  }
  if (scope.kind === "repo") return [];
  const [inScope, unbound] =
    scope.kind === "service"
      ? [
          views.filter((v) => plain(v.id) === scope.serviceId),
          `Service \`${scope.serviceId}\` binds no repository, so no finding can be attributed to it.`,
        ]
      : [
          filterServiceViews(views, { ownedBy: (input.team ?? "").trim() }),
          `The services team \`${scope.team}\` owns bind no repository, so no finding can be attributed to them.`,
        ];
  const azure = azureRepoGaps(inScope, plain, false);
  const gaps = [...invalidRepoGaps(inScope, plain, false), ...azure];
  if (repos.length === 0 && azure.length === 0)
    gaps.push({ category: "missing_relation_emit", detail: unbound });
  return gaps;
}

export function buildSecurityBrief(
  db: Database,
  input: SecurityInput,
  deps: {
    views: readonly ServiceView[];
    projectRepos: Readonly<Record<string, string>>;
    now: number;
    /** Absent: switched off. */
    securityHub?: AwsSecuritySetting;
  },
): Omit<SecurityBrief, "latencyMs"> {
  const resolved = resolveSecurityScope(deps.views, input);
  if (!resolved.ok) throw new Error(resolved.message);
  const minSeverity = input.minSeverity ?? "info";
  const limit = input.limit ?? DEFAULT_SECURITY_LIMIT;
  const includeSuppressed = input.includeSuppressed === true;
  const atLeast = (r: RankedGroup) => SEVERITY_RANK[r.group.severity] >= SEVERITY_RANK[minSeverity];

  const all = listFindingGroups(db, {
    projectRepos: deps.projectRepos,
    includeSuppressed,
  });
  // A NULL repo never merges with an attributed finding and is listed on its own, so the scoped set
  // below is attributed findings only.
  const wanted = resolved.scope.kind === "all" ? null : new Set(resolved.repos);
  const ranked = rankGroups(all, deps.now).filter(atLeast);
  const scoped = ranked.filter((r) => {
    const repo = r.group.effectiveRepoUrn;
    return repo !== null && (wanted === null || wanted.has(repo));
  });
  const homeless = ranked.filter((r) => r.group.effectiveRepoUrn === null);
  // Security Hub never names a repository, so in a report about one its findings say nothing.
  const unattributed = wanted === null ? homeless : homeless.filter((r) => !isHubOnly(r));
  const leftOut =
    wanted === null ? 0 : homeless.filter((r) => isHubOnly(r) && r.status === "open").length;
  const openScoped = scoped.filter((r) => r.status === "open");
  const unattributedOpen = homeless.filter((r) => r.status === "open");

  const topRanked = scoped.slice(0, limit);
  const fixableAll = openScoped.filter((r) => r.fixedVersion !== null);
  const fixableRanked = fixableAll.slice(0, limit);
  const unattributedTop = unattributed.slice(0, limit);
  const shown = [...topRanked, ...fixableRanked, ...unattributedTop];
  const ctx: LineContext = {
    db,
    titles: titlesFor(db, [
      ...new Set(shown.flatMap((r) => (r.group.members[0] ? [r.group.members[0].itemId] : []))),
    ]),
    places: hubPlaces(db, shown),
    claimants: claimantsByRepo(deps.views),
    rootsByRepo: new Map(),
  };
  const line = (r: RankedGroup) => toLine(r, ctx);
  const teamIds =
    resolved.scope.kind === "team"
      ? new Set(
          filterServiceViews(deps.views, { ownedBy: (input.team ?? "").trim() }).map((v) => v.id),
        )
      : null;
  const inScope = (v: ServiceView): boolean => {
    if (resolved.scope.kind === "service") return plain(v.id) === resolved.scope.serviceId;
    return teamIds === null || teamIds.has(v.id);
  };

  const scope = resolved.scope;
  const setting = deps.securityHub ?? { kind: "off" };
  const hub = scope.kind === "all" ? hubCoverageOf(db, setting, deps.now) : null;
  const coverage = sourceCoverage(db, hub);
  const github = shownGithubCoverage(db, resolved, deps.now);
  const gaps: GapNote[] = [
    ...coverageGaps(db, coverage),
    ...githubAlertGaps(github),
    ...(scope.kind === "all" ? securityHubGaps(db, hub, setting) : []),
    ...scopeGaps(deps.views, input, resolved),
  ];
  return {
    kind: "security",
    agentVersion: 1,
    generatedAt: deps.now,
    gaps,
    query: {
      scope: resolved.scope,
      repos: resolved.repos.map((r) => plain(r)),
      minSeverity,
      limit,
      includeSuppressed,
    },
    top: topRanked.map(line),
    topTotal: scoped.length,
    totalOpen: openScoped.length,
    attribution: attributionOf(openScoped, ctx.claimants),
    byService: byServiceCounts(openScoped, ctx.claimants, inScope),
    fixableNow: { count: fixableAll.length, top: fixableRanked.map(line) },
    // Same rule as the main list: `count` is open groups only (like `totalOpen`); `top` holds suppressed
    // groups only with `includeSuppressed`, because `listFindingGroups` returns none otherwise.
    unattributed: { count: unattributedOpen.length, top: unattributedTop.map(line), leftOut },
    coverage: {
      sources: coverage,
      reposWithoutFindings: reposWithoutFindings(
        db,
        resolved.repos,
        deps.projectRepos,
        deps.now,
      ).map((r) => plain(r)),
      github,
      securityHub: hub,
    },
  };
}
