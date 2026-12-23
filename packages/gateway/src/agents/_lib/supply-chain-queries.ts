// Builds the supply-chain brief from the V122 tables alone (I70): no request, no write, no model.
import type { Database } from "bun:sqlite";
import type { GapNote } from "@nimbus-dev/sdk";

import type { LicenseRule, SupplyChainConfig } from "../../config/supply-chain-toml.ts";
import { judgeLicenses, statedLicenses } from "../../supplychain/license-rule.ts";
import { registryQuestion } from "../../supplychain/package-url.ts";
import { readRepoStates } from "../../supplychain/store.ts";
import { type RepoState, SUPPLY_STEPS, type SupplyStep } from "../../supplychain/types.ts";
import { hardenedPlain } from "./render.ts";
import { type ChangeGroup, groupChanges, suspectUpgrades } from "./supply-chain-changes.ts";
import {
  type ChangedRow,
  type ComponentRow,
  changedRows,
  componentRows,
  type EvidenceRow,
  evidenceByPurl,
  type FileRow,
  fileRows,
} from "./supply-chain-rows.ts";
import type {
  ChangeRow,
  Cut,
  LicenseRow,
  ProvenanceState,
  ReleaseFileRow,
  SupplyChainBrief,
  SupplyChainBuildContext,
  SupplyChainPart,
} from "./supply-chain-types.ts";

const CHANGES_MAX = 40;
const FILES_MAX = 40;
const SHORT_MAX = 20;
const COMMON_MAX = 10;
const NAME_MAX = 160;
const PATH_MAX = 240;

const plain = (text: string): string => hardenedPlain(text, NAME_MAX);
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const orNull = (text: string | null): string | null => (text === null ? null : plain(text));

function cut<T, U>(all: readonly T[], max: number, show: (row: T) => U): Cut<U> {
  return { rows: all.slice(0, max).map(show), total: all.length };
}

function changeRow({ kind, first, scope, added, removed, advisories }: ChangeGroup): ChangeRow {
  const versions = (rows: readonly ChangedRow[]): string[] =>
    rows.map((r) => (r.version === null || r.version === "" ? "unknown" : plain(r.version)));
  return {
    kind,
    name: plain(first.name),
    ecosystem: plain(first.ecosystem),
    manifest: hardenedPlain(first.manifest, PATH_MAX),
    scope,
    from: versions(removed),
    to: versions(added),
    advisories: advisories.map((a) => ({ id: plain(a.id), severity: plain(a.severity) })),
  };
}

function resultOf(file: FileRow): ReleaseFileRow["result"] {
  if (file.is_signed === 1) return "signed";
  if (file.state === "verified") return "not_logged";
  return file.state === "none" ? "none" : "failed";
}

function fileRow(file: FileRow): ReleaseFileRow {
  return {
    name: plain(file.name),
    sha256: file.sha256,
    result: resultOf(file),
    reason: orNull(file.reason),
    commit: orNull(file.commit_sha),
    workflow: file.workflow === null ? null : hardenedPlain(file.workflow, PATH_MAX),
    level: orNull(file.level),
  };
}

function filesOf(all: readonly FileRow[], only: string | null): SupplyChainPart["files"] {
  const files = only === null ? all : all.filter((f) => f.name === only);
  const count = (result: ReleaseFileRow["result"]): number =>
    files.filter((f) => resultOf(f) === result).length;
  return {
    ...cut(files, FILES_MAX, fileRow),
    signed: count("signed"),
    not_logged: count("not_logged"),
    failed: count("failed"),
    none: count("none"),
  };
}

type Known = {
  readonly config: SupplyChainConfig;
  readonly evidence: ReadonlyMap<string, EvidenceRow>;
};

function provenanceOf(purl: string | null, known: Known): ProvenanceState {
  if (purl === null) return "not_covered";
  const question = registryQuestion(purl, known.config);
  if (question.kind !== "ask") return question.kind;
  return known.evidence.get(purl)?.state ?? "not_asked";
}

function packagesOf(
  components: readonly ComponentRow[],
  groups: readonly ChangeGroup[],
  known: Known,
): NonNullable<SupplyChainPart["packages"]> {
  const byEcosystem = Map.groupBy(components, (c) => c.ecosystem ?? "other");
  const provenance = [...byEcosystem].map(([ecosystem, rows]) => {
    const counts: Partial<Record<ProvenanceState, number>> = {};
    for (const row of rows) {
      const state = provenanceOf(row.purl, known);
      counts[state] = (counts[state] ?? 0) + 1;
    }
    return { ecosystem: plain(ecosystem), total: rows.length, counts };
  });
  provenance.sort((a, b) => b.total - a.total);
  const without = groups
    .flatMap((g) => g.added)
    .filter((r) => r.scope === "runtime" && provenanceOf(r.purl, known) === "none")
    .map((r) => `${r.name} ${r.version ?? ""}`.trim());
  return {
    total: components.length,
    provenance: provenance.map(({ ecosystem, counts }) => ({ ecosystem, counts })),
    changedWithout: cut([...new Set(without)], SHORT_MAX, plain),
  };
}

interface Licensed {
  readonly name: string;
  readonly version: string | null;
  readonly stated: readonly string[];
}

/** The package list, and what came in that the list does not have. */
function licensedPackages(
  components: readonly ComponentRow[],
  groups: readonly ChangeGroup[],
): Licensed[] {
  const keyOf = (r: { purl: string | null; name: string; version: string | null }): string =>
    r.purl ?? JSON.stringify([r.name, r.version]);
  const all = new Map<string, Licensed>();
  for (const row of groups.flatMap((g) => g.added)) {
    all.set(keyOf(row), { ...row, stated: statedLicenses(row.license) });
  }
  for (const row of components) {
    const key = keyOf(row);
    const stated = statedLicenses(row.license_concluded, row.license_declared);
    // A list that states none does not take back what the change said.
    all.set(key, { ...row, stated: stated.length > 0 ? stated : (all.get(key)?.stated ?? []) });
  }
  return [...all.values()];
}

function licensesOf(
  packages: readonly Licensed[],
  rule: LicenseRule | undefined,
): NonNullable<SupplyChainPart["licenses"]> {
  const judged =
    rule === undefined
      ? []
      : packages.map((p) => ({ ...p, result: judgeLicenses(p.stated, rule) }));
  const show = (p: (typeof judged)[number]): LicenseRow => ({
    name: plain(p.name),
    version: orNull(p.version),
    stated: p.stated.map(plain),
    result: p.result,
  });
  const counts = new Map<string, number>();
  for (const text of packages.map((p) => p.stated.join(" / ") || "not stated")) {
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  const common = [...counts].sort((a, b) => b[1] - a[1]).slice(0, COMMON_MAX);
  return {
    violates: cut(
      judged.filter((p) => p.result === "violates"),
      SHORT_MAX,
      show,
    ),
    unknown: cut(
      judged.filter((p) => p.result === "unknown"),
      SHORT_MAX,
      show,
    ),
    common: common.map(([license, count]) => ({ license: plain(license), count })),
  };
}

/** The registries are not GitHub: their answers say nothing of how fresh the repository is. */
function readAt(state: RepoState | undefined): number | null {
  const times = SUPPLY_STEPS.filter((s) => s !== "registries").flatMap(
    (s) => state?.steps[s]?.okAt ?? [],
  );
  return times.length === 0 ? null : Math.max(...times);
}

function partOf(
  db: Database,
  repo: string,
  state: RepoState | undefined,
  ctx: SupplyChainBuildContext,
): SupplyChainPart {
  const release = state?.latestReleaseTag ?? null;
  const known: Known = { config: ctx.config, evidence: evidenceByPurl(db, repo) };
  // Rows of an earlier release are never shown as this one's.
  const changesKnown = release !== null && state?.changesReleaseTag === release;
  const filesKnown = release !== null && state?.artifactsReleaseTag === release;
  const packagesKnown = (state?.steps.packages?.okAt ?? null) !== null;
  const groups = changesKnown ? groupChanges(changedRows(db, repo, release)) : [];
  const components = packagesKnown ? componentRows(db, repo) : [];
  const ofKind = (kind: ChangeRow["kind"]): number => groups.filter((g) => g.kind === kind).length;
  const suspects = suspectUpgrades(groups, known.evidence);
  return {
    repo,
    release: orNull(release),
    releaseKnown: release !== null || (state?.steps.release?.okAt ?? null) !== null,
    readAt: readAt(state),
    changes: changesKnown
      ? {
          ...cut(groups, CHANGES_MAX, changeRow),
          added: ofKind("added"),
          removed: ofKind("removed"),
          changed: ofKind("changed"),
        }
      : null,
    newAdvisories: new Set(groups.flatMap((g) => g.advisories.map((a) => a.id))).size,
    files: filesKnown ? filesOf(fileRows(db, repo, release), ctx.scope.file) : null,
    packages: packagesKnown ? packagesOf(components, groups, known) : null,
    suspects: cut(suspects, SHORT_MAX, (s) => ({
      ...s,
      ecosystem: plain(s.ecosystem),
      name: plain(s.name),
      from: plain(s.from),
      to: plain(s.to),
    })),
    licenses:
      packagesKnown || changesKnown
        ? licensesOf(licensedPackages(components, groups), ctx.config.licenseRule)
        : null,
  };
}

const STEP_NAMES: Readonly<Record<SupplyStep, string>> = {
  release: "Latest release",
  changes: "Dependency changes",
  packages: "Package list",
  artifacts: "Release files",
  registries: "npm and PyPI",
};

/** Whether a run that was cut short left this step without an answer for the current release. */
function unanswered(state: RepoState, step: SupplyStep, registries: boolean): boolean {
  if (state.lastAttemptAt === null || (step === "registries" && !registries)) return false;
  const release = state.latestReleaseTag;
  if (step === "changes") return release !== null && state.changesReleaseTag !== release;
  if (step === "artifacts") return release !== null && state.artifactsReleaseTag !== release;
  return (state.steps[step]?.okAt ?? null) === null;
}

function gapsOf(states: readonly RepoState[], registries: boolean): GapNote[] {
  return states.flatMap((state) =>
    SUPPLY_STEPS.flatMap((step): GapNote[] => {
      const { gap = null, okAt = null } = state.steps[step] ?? {};
      if (gap === null && !unanswered(state, step, registries)) return [];
      const why = gap === null ? "a later run goes on from there" : hardenedPlain(gap, 400);
      const last = okAt === null ? "never read" : `last read ${dayOf(okAt)}`;
      const detail = `${state.repo}: ${STEP_NAMES[step]} (${last}): ${why}`;
      return [{ category: "missing_connector", detail }];
    }),
  );
}

export function buildSupplyChainBrief(
  db: Database,
  ctx: SupplyChainBuildContext,
): Omit<SupplyChainBrief, "latencyMs"> {
  const { scope, config } = ctx;
  const states = readRepoStates(db).filter((s) => scope.repos.includes(s.repo));
  return {
    kind: "supply_chain",
    agentVersion: 1,
    generatedAt: ctx.now,
    gaps: gapsOf(states, config.registries),
    query: { ...scope, file: orNull(scope.file) },
    syncProblem: ctx.syncProblem,
    registries: config.registries,
    licenseRule: config.licenseRule ?? null,
    parts: scope.repos.map((repo) =>
      partOf(
        db,
        repo,
        states.find((s) => s.repo === repo),
        ctx,
      ),
    ),
  };
}
