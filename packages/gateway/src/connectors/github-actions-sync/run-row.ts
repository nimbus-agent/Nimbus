import { RUN_MARK } from "../../index/ci-run-store.ts";
import type { SyncContext } from "../../sync/types.ts";
import { buildCiRunMetadata, normalizeGithubActionsConclusion } from "../ci-run-meta.ts";
import { numberField, stringField } from "../unknown-record.ts";

function runTitle(run: Record<string, unknown>, id: number): string {
  const conclusion = stringField(run, "conclusion");
  const status = stringField(run, "status");
  const base = stringField(run, "display_title") ?? stringField(run, "name") ?? `Run ${String(id)}`;
  if (conclusion !== undefined && conclusion !== "") return `${base} — ${conclusion}`;
  if (status !== undefined && status !== "") return `${base} (${status})`;
  return base;
}

/**
 * The full `ci_run` metadata for one GitHub Actions `workflow_run`. Raw keys keep their historical
 * camelCase names for display; readers read only the canonical keys `buildCiRunMetadata` adds.
 * `repo` is new: before the contract the repo full name lived only in `externalId`, which is why
 * DORA's deploy lane could never match a GitHub Actions run.
 */
export function githubActionsRunMetadata(
  repoFull: string,
  run: Record<string, unknown>,
  now: number,
): Record<string, unknown> {
  const conclusion = stringField(run, "conclusion");
  const status = stringField(run, "status");
  const name = stringField(run, "name");
  const headBranch = stringField(run, "head_branch");
  const headSha = stringField(run, "head_sha");
  const runStarted = stringField(run, "run_started_at");
  const updatedAt = stringField(run, "updated_at");
  const tEnd = updatedAt === undefined ? now : Date.parse(updatedAt);
  const tStart = runStarted === undefined ? tEnd : Date.parse(runStarted);
  const durationMs =
    Number.isFinite(tEnd) && Number.isFinite(tStart) && tEnd >= tStart ? tEnd - tStart : null;
  const raw: Record<string, unknown> = {
    workflowName: name ?? null,
    runId: numberField(run, "id") ?? null,
    event: stringField(run, "event") ?? null,
    headSha: headSha ?? null,
    headBranch: headBranch ?? null,
    durationMs,
    status: status ?? null,
  };
  return buildCiRunMetadata(raw, {
    conclusion: normalizeGithubActionsConclusion(status, conclusion),
    conclusionRaw: conclusion ?? status,
    branch: headBranch,
    repo: repoFull,
    workflowName: name,
    headSha,
  });
}

export function runExternalId(full: string, id: number): string {
  return `${full}${RUN_MARK}${String(id)}`;
}

export function runCreatedMs(run: Record<string, unknown>): number {
  const raw = stringField(run, "created_at");
  return raw === undefined ? Number.NaN : Date.parse(raw);
}

export function writeRun(
  ctx: SyncContext,
  full: string,
  run: Record<string, unknown>,
  id: number,
  now: number,
): void {
  const url = stringField(run, "html_url") ?? null;
  const title = runTitle(run, id);
  const createdMs = runCreatedMs(run);
  ctx.upsertItem({
    // Written out: the lane census reads this file on its own.
    service: "github_actions",
    type: "ci_run",
    externalId: runExternalId(full, id),
    title: title.length > 512 ? title.slice(0, 512) : title,
    bodyPreview: "",
    url,
    canonicalUrl: url,
    modifiedAt: Number.isFinite(createdMs) ? createdMs : now,
    authorId: null,
    metadata: githubActionsRunMetadata(full, run, now),
    pinned: false,
    syncedAt: now,
  });
}
