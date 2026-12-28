// Phase 12 slice 9: the `security` lane of `nimbus excellence`, per declared service: the open critical
// and high finding counts and the oldest open critical. Display-only: nothing else in the brief reads it.
// A pure read over the local index, like the other lanes in `excellence-queries.ts`; kept in
// `agents/_lib/` (static rule D22(d)): only `agents/excellence.ts` emits.
//
// Exposure (owner ruling X1, 2026-12-21): the lane is filled only for the owner's local CLI (a `ui`
// caller is admitted too, but the desktop app has no excellence view and `agents.excellence` is not on
// the Tauri allowlist). The IPC layer decides (`ipc/_lib/excellence-security-caller.ts`) and hands the
// agent `ExcellenceSecurityAccess` only then; without it `runExcellence` runs no security read at all
// and the lane carries `EXCELLENCE_SECURITY_REFUSAL` (`excellence-disclosures.ts`).

import type { Database } from "bun:sqlite";

import type { ServiceConfig } from "../../metrics/dora-config.ts";
import { type FindingGroup, listFindingGroups } from "../../security/findings/finding-query.ts";
import { forgeRepoUrns } from "../../security/findings/normalize.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import type { SecurityLaneRow } from "./excellence-types.ts";
import { hardenedPlain } from "./render.ts";
import { reposWithoutFindings } from "./security-coverage.ts";

/**
 * What the agent needs to fill the lane, present only for an allowed caller. `loadProjectRepos` is a
 * thunk so a throw while loading `[security.project_repos]` happens inside the lane's `guard` and
 * degrades this lane alone.
 */
export type ExcellenceSecurityAccess = {
  readonly loadProjectRepos: () => Readonly<Record<string, string>>;
};

const LABEL_MAX = 120;
// Repo URNs are capped at the IPC param limit, as the security brief does, so two never collapse to one.
const REPO_MAX = 256;

/**
 * A declared service's forge repos, from its CONFIG (a just-declared service may not be projected into
 * a `ServiceView` yet). `jenkins:`/`circleci:` bindings are not forge repos and are dropped.
 */
export function serviceRepoUrns(c: ServiceConfig): string[] {
  return forgeRepoUrns(c.repos.map((r) => `${r.provider}:${r.providerId}`));
}

function titleOf(db: Database, itemId: string): string | undefined {
  const row = db.query("SELECT title FROM item WHERE id = ?").get(itemId) as {
    title: string;
  } | null;
  return row?.title;
}

/**
 * The lowest `CVE-*` id across the group's members, else its lowest advisory id, else the first
 * member's item title, else its package, rule or "untitled finding" (the security brief's fallbacks);
 * always hardened, since every one of them is scanner-supplied text.
 */
export function oldestCriticalLabel(db: Database, g: FindingGroup): string {
  const ids = [...new Set(g.members.flatMap((m) => m.advisoryIds))].sort(codeUnitCompare);
  const first = g.members[0];
  const advisory = ids.find((a) => a.startsWith("CVE-")) ?? ids[0];
  const title =
    advisory === undefined && first !== undefined ? titleOf(db, first.itemId) : undefined;
  const packageKey = g.members.find((m) => m.packageKey !== null)?.packageKey ?? null;
  return hardenedPlain(
    advisory ?? title ?? packageKey ?? first?.rule ?? "untitled finding",
    LABEL_MAX,
  );
}

/**
 * The oldest critical group: the minimum `firstSeen`, a tie broken by group key in code-unit order.
 * Independent of input order (`listFindingGroups` happens to sort by key; this does not rely on it).
 */
export function oldestCritical(groups: readonly FindingGroup[]): FindingGroup | undefined {
  let best: FindingGroup | undefined;
  for (const g of groups) {
    if (g.severity !== "critical") continue;
    if (
      best === undefined ||
      g.firstSeen < best.firstSeen ||
      (g.firstSeen === best.firstSeen && codeUnitCompare(g.groupKey, best.groupKey) < 0)
    ) {
      best = g;
    }
  }
  return best;
}

/** Every declared service (the whole config, not only the scope) claiming each repo. */
function claimantsByRepo(all: readonly ServiceConfig[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const c of all) {
    for (const repo of serviceRepoUrns(c)) {
      const list = out.get(repo) ?? [];
      list.push(c.serviceId);
      out.set(repo, list);
    }
  }
  return out;
}

type LaneInput = {
  readonly db: Database;
  readonly projectRepos: Readonly<Record<string, string>>;
  readonly groups: readonly FindingGroup[];
  readonly claimants: ReadonlyMap<string, readonly string[]>;
};

function rowFor(c: ServiceConfig, input: LaneInput): SecurityLaneRow {
  const repos = serviceRepoUrns(c);
  if (repos.length === 0) return { id: c.serviceId, kind: "no_repos" };
  const uncovered = reposWithoutFindings(input.db, repos, input.projectRepos);
  if (uncovered.length === repos.length) return { id: c.serviceId, kind: "no_scanner_data" };
  const mine = new Set(repos);
  const groups = input.groups.filter(
    (g) => g.effectiveRepoUrn !== null && mine.has(g.effectiveRepoUrn),
  );
  const oldest = oldestCritical(groups);
  const shared = new Set(repos.flatMap((r) => input.claimants.get(r) ?? []));
  shared.delete(c.serviceId);
  return {
    id: c.serviceId,
    kind: "counts",
    critical: groups.filter((g) => g.severity === "critical").length,
    high: groups.filter((g) => g.severity === "high").length,
    oldestCritical:
      oldest === undefined
        ? null
        : { firstSeenMs: oldest.firstSeen, label: oldestCriticalLabel(input.db, oldest) },
    shared: [...shared].sort(codeUnitCompare),
    uncoveredRepos: uncovered.map((r) => hardenedPlain(r, REPO_MAX)),
  };
}

/**
 * One row per declared service in scope. The open groups come from `listFindingGroups` (deduplicated
 * across scanners; suppressed and resolved excluded in SQL), read once over every scoped repo; `all`
 * is the whole declared config, so a repo shared with a service outside `--service`/`--team` is named.
 */
export function securityLane(
  db: Database,
  declared: readonly ServiceConfig[],
  all: readonly ServiceConfig[],
  projectRepos: Readonly<Record<string, string>>,
): SecurityLaneRow[] {
  const repoUrns = forgeRepoUrns(declared.flatMap(serviceRepoUrns));
  const groups = repoUrns.length === 0 ? [] : listFindingGroups(db, { projectRepos, repoUrns });
  const input: LaneInput = { db, projectRepos, groups, claimants: claimantsByRepo(all) };
  return declared.map((c) => rowFor(c, input));
}
