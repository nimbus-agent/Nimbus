// Builds the posture brief from the local index: one ranked list over three lanes, and what could not be read.

import type { Database } from "bun:sqlite";
import type { GapNote } from "@nimbus-dev/sdk";
import { SEVERITY_RANK } from "../../security/findings/finding-query.ts";
import type { FindingSeverity } from "../../security/findings/normalize.ts";
import { type RankedPosture, rankPosture } from "./posture-rank.ts";
import { readTrivy, readWiz, readWorkloads, sourceState, wizOpenWalk } from "./posture-sources.ts";
import type {
  PostureBrief,
  PostureInput,
  PostureLane,
  PostureLaneSummary,
  PostureLine,
  PostureScope,
  PostureService,
  PostureSource,
} from "./posture-types.ts";
import { hardenedPlain } from "./render.ts";

export const POSTURE_DEFAULT_LIMIT = 20;
const TOP_RESOURCES = 5;
const TITLE_MAX = 200;
const NAME_MAX = 128;
const ID_MAX = 256;

export type PostureBuildContext = {
  readonly scope: PostureScope;
  /** The declared services; `null` when the declarations cannot be read. */
  readonly services: readonly PostureService[] | null;
  readonly projectRepos: Readonly<Record<string, string>>;
  readonly trivyEnabled: boolean;
  readonly now: number;
};

function lineOf(r: RankedPosture): PostureLine {
  const f = r.finding;
  return {
    id: hardenedPlain(f.id, ID_MAX),
    lane: f.lane,
    source: f.source,
    title: hardenedPlain(f.title, TITLE_MAX),
    severity: f.severity,
    resource: hardenedPlain(f.resource, NAME_MAX),
    place: hardenedPlain(f.place, NAME_MAX),
    score: r.score,
    exploitability: r.exploitability,
    blastRadius: r.blastRadius,
    criticality: r.criticality,
  };
}

function laneSummary(
  ranked: readonly RankedPosture[],
  lane: PostureLane,
  covered: boolean,
): PostureLaneSummary {
  const bySeverity: Record<FindingSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
  // By name and place: two repositories can each have a `main.tf`, two accounts a bucket of one name.
  const counts = new Map<string, { resource: string; place: string; count: number }>();
  let total = 0;
  for (const { finding: f } of ranked) {
    if (f.lane !== lane) continue;
    total += 1;
    bySeverity[f.severity] += 1;
    const key = JSON.stringify([f.resource, f.place]);
    const { count } = counts.get(key) ?? { count: 0 };
    counts.set(key, { resource: f.resource, place: f.place, count: count + 1 });
  }
  // `ranked` is in score order and the sort is stable, so equal counts keep the riskier resource first.
  const topResources = [...counts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, TOP_RESOURCES)
    .map(({ resource, place, count }) => ({
      resource: hardenedPlain(resource, NAME_MAX),
      place: hardenedPlain(place, NAME_MAX),
      count,
    }));
  return { covered, total, bySeverity, topResources };
}

const REMEDY: Readonly<Record<PostureSource, string>> = {
  wiz: "nimbus connector auth wiz",
  kubernetes: "nimbus connector auth kubernetes",
  trivy: "set `[trivy] enabled = true` in nimbus.toml, then restart the gateway",
};

function targetGaps(scope: PostureScope): GapNote[] {
  const gap = (detail: string, remediation: string): GapNote => ({
    category: "missing_relation_emit",
    detail,
    remediation,
  });
  if (scope.kind === "all") {
    return scope.repos.length > 0
      ? []
      : [
          gap(
            "No infrastructure repository is declared, so infrastructure as code was not looked at.",
            'add `[posture.target.<id>]` with `repos = ["github:owner/name"]` to nimbus.toml',
          ),
        ];
  }
  const id = scope.kind === "target" ? hardenedPlain(scope.name ?? "", NAME_MAX) : "<id>";
  const table = `\`[posture.target.${id}]\` in nimbus.toml`;
  const out: GapNote[] = [];
  if (scope.cloud === "none") {
    out.push(
      gap(
        "This target names no cloud account, so Wiz findings were not looked at.",
        `set \`accounts = ["<account id or name>"]\` under ${table}`,
      ),
    );
  }
  if (!scope.cluster) {
    out.push(
      gap(
        "This target does not include the cluster, so its workloads were not looked at.",
        `set \`cluster = true\` under ${table}`,
      ),
    );
  }
  if (scope.repos.length === 0) {
    out.push(
      gap(
        "This target names no repository, so infrastructure as code was not looked at.",
        `set \`repos = ["github:owner/name"]\` under ${table}`,
      ),
    );
  }
  return out;
}

function gapsOf(
  ctx: PostureBuildContext,
  sources: PostureBrief["coverage"]["sources"],
  sameNameAccounts: number,
): GapNote[] {
  const gaps = targetGaps(ctx.scope);
  for (const s of sources) {
    if (s.state !== "not_connected" && s.state !== "off" && s.state !== "unauthenticated") continue;
    gaps.push({
      category: "missing_connector",
      detail: `\`${s.source}\` cannot be read for this target.`,
      remediation: REMEDY[s.source],
    });
  }
  if (ctx.services === null) {
    gaps.push({
      category: "missing_relation_emit",
      detail:
        "The `[ci.service.*]` declarations cannot be read, so every blast radius is unknown and counts as 1.",
      remediation: "`nimbus config explain ci.service` names the bad entry",
    });
  }
  if (sameNameAccounts > 1) {
    gaps.push({
      category: "missing_relation_emit",
      detail: `${String(sameNameAccounts)} cloud accounts have this name; all of them are shown.`,
      remediation: "ask for one by its account id",
    });
  }
  return gaps;
}

function unplacedLack(cloud: PostureScope["cloud"]): PostureBrief["coverage"]["wizUnplacedLack"] {
  if (typeof cloud !== "object" || cloud.projects.length === 0) return "account";
  return cloud.accounts.length === 0 ? "project" : "account or project";
}

export function buildPostureBrief(
  db: Database,
  input: PostureInput,
  ctx: PostureBuildContext,
  accountsNamed: number,
): PostureBrief {
  const { scope } = ctx;
  const minSeverity = input.minSeverity ?? "info";
  const limit = input.limit ?? POSTURE_DEFAULT_LIMIT;
  const wiz = readWiz(db, scope);
  const workloads = readWorkloads(db, scope);
  const trivy = readTrivy(db, scope, ctx.projectRepos);
  const all = [...wiz.findings, ...workloads.findings, ...trivy.findings];
  const wanted = all.filter((f) => SEVERITY_RANK[f.severity] >= SEVERITY_RANK[minSeverity]);
  const ranked = rankPosture(wanted, scope, ctx.services);

  const hasCloud = scope.cloud !== "none";
  const needed: PostureSource[] = [];
  if (hasCloud) needed.push("wiz");
  if (scope.cluster) needed.push("kubernetes");
  if (scope.repos.length > 0) needed.push("trivy");
  const sources = needed.map((source) => ({
    source,
    ...sourceState(db, source, ctx.trivyEnabled),
  }));
  const wizState = sources.find((s) => s.source === "wiz")?.state;
  const wizRead =
    wizState !== undefined && wizState !== "not_connected" && wizState !== "never_synced";
  return {
    kind: "posture",
    agentVersion: 1,
    generatedAt: ctx.now,
    latencyMs: 0,
    gaps: gapsOf(ctx, sources, accountsNamed),
    query: {
      scope: {
        kind: scope.kind,
        name: scope.name === null ? null : hardenedPlain(scope.name, NAME_MAX),
      },
      minSeverity,
      limit,
    },
    top: ranked.slice(0, limit).map(lineOf),
    total: ranked.length,
    belowSeverity: all.length - ranked.length,
    lanes: {
      cloud: laneSummary(ranked, "cloud", hasCloud),
      runtime: laneSummary(ranked, "runtime", hasCloud || scope.cluster),
      iac: laneSummary(ranked, "iac", scope.repos.length > 0),
    },
    coverage: {
      sources,
      wizOpenWalk: wizRead ? wizOpenWalk(db) : null,
      wizUnplaced: wiz.unplaced,
      wizUnplacedLack: unplacedLack(scope.cloud),
      uncheckedWorkloads: workloads.unchecked,
      trivyUnplaced: trivy.unplaced,
      reposNotRead: trivy.reposNotRead.map((r) => hardenedPlain(r, ID_MAX)),
    },
  };
}
