import { itemPrimaryKey } from "../../index/item-key.ts";
import { httpFailed, unreachable, unreadableAnswer } from "../../sync/request-failed.ts";
import type { SyncRequestFailedError } from "../../sync/types.ts";
import { storedRunIsUnfinished } from "../ci-run-refresh.ts";
import { asRecord, numberField, stringField } from "../unknown-record.ts";
import {
  type GhaRun,
  type GithubAnswer,
  githubGet,
  repoUrl,
  SERVICE_ID,
  tryGithubGet,
} from "./api.ts";
import { newestOwnPulls, type OwnPull } from "./own-pulls.ts";
import { runCreatedMs, runExternalId, writeRun } from "./run-row.ts";

export const INITIAL_DEPTH_DAYS = 14;
const DAY_MS = 86_400_000;
const WHAT = "github_actions runs";
/** Pull requests looked at in one visit to someone else's repository. */
const OWN_PULLS_PER_VISIT = 5;

/** One repository's runs; `failure` is why none, or not all, were read. */
export interface RepoRuns {
  readonly upserted: number;
  readonly failure: SyncRequestFailedError | null;
}

type RunRecord = { readonly run: Record<string, unknown>; readonly id: number };

function listedRuns(answer: GithubAnswer): RunRecord[] | null {
  const list = asRecord(answer.json)?.["workflow_runs"];
  if (!Array.isArray(list)) return null;
  return list.flatMap((entry: unknown) => {
    const run = asRecord(entry);
    const id = run === undefined ? undefined : numberField(run, "id");
    return run === undefined || id === undefined ? [] : [{ run, id }];
  });
}

function tooOld(run: GhaRun, r: Record<string, unknown>): boolean {
  return runCreatedMs(r) < run.now - INITIAL_DEPTH_DAYS * DAY_MS;
}

function listFailure(
  run: GhaRun,
  full: string,
  answer: GithubAnswer,
): SyncRequestFailedError | null {
  if (answer.ok) return listedRuns(answer) === null ? unreadableAnswer(WHAT, answer.text) : null;
  run.ctx.logger.warn(
    { serviceId: SERVICE_ID, repo: full, status: answer.status },
    "github_actions sync: failed to list runs",
  );
  return answer.status === null ? unreachable(WHAT) : httpFailed(WHAT, answer.status);
}

/** The 30 newest runs of a repository, whoever started them. */
export async function readAllRuns(
  run: GhaRun,
  repos: Record<string, number>,
  full: string,
): Promise<RepoRuns> {
  const answer = await githubGet(run, repoUrl(run, full, "/actions/runs?per_page=30"));
  const failure = listFailure(run, full, answer);
  if (failure !== null) return { upserted: 0, failure };
  const lastSeen = repos[full] ?? 0;
  let upserted = 0;
  for (const { run: r, id } of listedRuns(answer) ?? []) {
    const known = id <= lastSeen;
    if (
      known &&
      !storedRunIsUnfinished(run.ctx.itemMetadata, SERVICE_ID, runExternalId(full, id))
    ) {
      continue;
    }
    if (tooOld(run, r)) continue;
    writeRun(run.ctx, full, r, id, run.now);
    upserted += 1;
    repos[full] = Math.max(repos[full] ?? 0, id);
  }
  repos[full] ??= lastSeen;
  return { upserted, failure: null };
}

/** A run on this pull request's own branch, not on a branch of the same name somewhere else. */
export function isRunOf(pull: OwnPull, r: Record<string, unknown>): boolean {
  if (stringField(r, "event")?.startsWith("pull_request") !== true) return false;
  if (stringField(r, "head_branch") !== pull.branch) return false;
  const repo = asRecord(r["head_repository"]);
  const owner = stringField(asRecord(repo?.["owner"]) ?? {}, "login")?.toLowerCase();
  if (owner === undefined || pull.headOwner === null) {
    return stringField(r, "head_sha") === pull.headSha;
  }
  return owner === pull.headOwner;
}

function pullsToVisit(run: GhaRun, pulls: readonly OwnPull[]): OwnPull[] {
  const recent = pulls.filter((p) => p.open || run.now - p.updatedMs < DAY_MS);
  // Two pull requests can come from one branch; it is asked for once.
  const byBranch = new Map<string, OwnPull>();
  for (const p of recent) {
    const key = `${p.headOwner ?? p.headSha}:${p.branch}`;
    if (!byBranch.has(key)) byBranch.set(key, p);
  }
  return [...byBranch.values()].slice(0, OWN_PULLS_PER_VISIT);
}

/** The runs of the owner's recent pull requests in a repository that is not theirs. */
export async function readOwnRuns(run: GhaRun, full: string, login: string): Promise<RepoRuns> {
  const page = await newestOwnPulls(run, full, login);
  if (page === null) return { upserted: 0, failure: unreachable(WHAT) };
  let upserted = 0;
  for (const pull of pullsToVisit(run, page.pulls)) {
    const query = `/actions/runs?branch=${encodeURIComponent(pull.branch)}&per_page=30`;
    const answer = await tryGithubGet(run, repoUrl(run, full, query));
    const failure = listFailure(run, full, answer);
    if (failure !== null) return { upserted, failure };
    for (const { run: r, id } of listedRuns(answer) ?? []) {
      if (!isRunOf(pull, r) || tooOld(run, r) || isSettled(run, full, id)) continue;
      writeRun(run.ctx, full, r, id, run.now);
      upserted += 1;
    }
  }
  return { upserted, failure: null };
}

/** Stored, and with an end: nothing about it changes any more. */
function isSettled(run: GhaRun, full: string, id: number): boolean {
  const externalId = runExternalId(full, id);
  return (
    run.ctx.itemExists(itemPrimaryKey(SERVICE_ID, externalId)) &&
    !storedRunIsUnfinished(run.ctx.itemMetadata, SERVICE_ID, externalId)
  );
}
