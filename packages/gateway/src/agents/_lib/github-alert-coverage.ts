// What the `github_security` sync could read, for the reports: from its cursor, which holds per watched repository and
// list whether it was read. A list that was refused or not read yet must never look like one without findings.

import type { Database } from "bun:sqlite";
import {
  type AlertList,
  GITHUB_SECURITY_SERVICE_ID,
} from "../../connectors/github-security/alert-mapping.ts";
import {
  type AlertMemory,
  decodeAlertMemory,
  type ListState,
  type RepoMemory,
  unreadRepo,
  watchedRepos,
} from "../../connectors/github-security/read-state.ts";
import { isConnectorConnected } from "../../db/connector-connected.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";

export type GithubRepoCoverage = {
  readonly repoUrn: string;
  /** False for a repository that is not among those whose alerts are read. */
  readonly watched: boolean;
  readonly lists: Readonly<
    Record<AlertList, { readonly state: ListState; readonly completeMs: number | null }>
  >;
};

export type GithubAlertCoverage = {
  /** False before the first run: nothing is known of any repository. */
  readonly readYet: boolean;
  readonly repos: readonly GithubRepoCoverage[];
  /** Watched repositories beyond the fifty that are read; 0 unless the whole index was asked for. */
  readonly dropped: number;
};

const FORGE = "github:";
const urnOf = (name: string): string => `${FORGE}${name.toLowerCase()}`;

function memoryOf(db: Database, nowMs?: number): AlertMemory | null {
  const cursor = loadSchedulerState(db, GITHUB_SECURITY_SERVICE_ID)?.cursor ?? null;
  return decodeAlertMemory(cursor, nowMs);
}

function coverageOf({ name, lists }: RepoMemory, watched: boolean): GithubRepoCoverage {
  const of = (list: AlertList) => ({
    state: lists[list].state,
    completeMs: lists[list].completeMs,
  });
  return {
    repoUrn: urnOf(name),
    watched,
    lists: { dependabot: of("dependabot"), code: of("code"), secret: of("secret") },
  };
}

/** Null when GitHub is not connected, and for a target without a GitHub repository. */
export function githubAlertCoverage(
  db: Database,
  repos: readonly string[] | "all",
  nowMs?: number,
): GithubAlertCoverage | null {
  if (!isConnectorConnected(db, GITHUB_SECURITY_SERVICE_ID)) return null;
  const memory = memoryOf(db, nowMs);
  const known = memory === null ? [] : watchedRepos(memory);
  const readYet = memory !== null;
  if (repos === "all") {
    const dropped = memory?.dropped ?? 0;
    return { readYet, repos: known.map((r) => coverageOf(r, true)), dropped };
  }
  const wanted = repos.filter((r) => r.startsWith(FORGE));
  if (wanted.length === 0) return null;
  const byUrn = new Map(known.map((r) => [urnOf(r.name), r]));
  const lines = wanted.map((urn) => {
    const found = byUrn.get(urn.toLowerCase());
    // Before the first run it is not known which repositories are watched, so none is called unwatched.
    const watched = found !== undefined || !readYet;
    return coverageOf(found ?? unreadRepo(urn.slice(FORGE.length)), watched);
  });
  return { readYet, repos: lines, dropped: 0 };
}

export function isWholeRead(r: GithubRepoCoverage): boolean {
  return r.watched && Object.values(r.lists).every((l) => l.state === "read");
}

/** The repositories, as `github:owner/repo`, of which all three lists were read to their end. */
export function wholeReadRepos(db: Database, nowMs?: number): ReadonlySet<string> {
  const coverage = githubAlertCoverage(db, "all", nowMs);
  return new Set((coverage?.repos ?? []).filter(isWholeRead).map((r) => r.repoUrn));
}

/** Whether GitHub's alerts of a target's repositories were all read; null when that is no question for it. */
export function githubAlertsRead(db: Database, repos: readonly string[]): boolean | null {
  const coverage = githubAlertCoverage(db, repos);
  return coverage === null ? null : coverage.repos.every(isWholeRead);
}
