// The scheduled sync: the job list, each job's new builds, and the cursor that bounds them.

import { syncPassCursorSuccess } from "../../sync/pass-cursor-sync-result.ts";
import { httpFailed, unreadableAnswer } from "../../sync/request-failed.ts";
import type { SyncContext, SyncResult } from "../../sync/types.ts";
import {
  flattenJenkinsApiJobs,
  JENKINS_JOBS_API_TREE,
  type JenkinsApiJobNode,
} from "../jenkins-api-jobs.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";
import { jenkinsGetJson, jenkinsJobRoot } from "./api.ts";
import { SERVICE_ID } from "./base.ts";
import { upsertJenkinsBuildRowIfNew } from "./build-row.ts";

const CURSOR_PREFIX = "nimbus-jnk1:";

type JenkinsSyncCursorV1 = { jobs: Record<string, number> };

function encodeCursor(c: JenkinsSyncCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

function decodeCursor(raw: string | null): JenkinsSyncCursorV1 | null {
  const rec = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX);
  if (rec === null) {
    return null;
  }
  const jobsRaw = rec["jobs"];
  if (jobsRaw === null || typeof jobsRaw !== "object" || Array.isArray(jobsRaw)) {
    return { jobs: {} };
  }
  const jobs: Record<string, number> = {};
  for (const [k, v] of Object.entries(jobsRaw as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      jobs[k] = Math.floor(v);
    }
  }
  return { jobs };
}

async function syncJenkinsJobBuilds(
  ctx: SyncContext,
  job: { fullName: string; url?: string },
  base: string,
  auth: string,
  lastSeen: number,
  floorMs: number,
  now: number,
): Promise<{ upserted: number; bytes: number; maxNum: number }> {
  const tree = encodeURIComponent("builds[number,url,result,duration,timestamp,building]{0,25}");
  const bUrl = `${jenkinsJobRoot(base, job.fullName)}/api/json?tree=${tree}`;
  const bRes = await jenkinsGetJson(bUrl, auth);
  const bytes = bRes.text.length;
  if (!bRes.ok || bRes.json === null || typeof bRes.json !== "object") {
    return { upserted: 0, bytes, maxNum: lastSeen };
  }
  const buildsRaw = (bRes.json as Record<string, unknown>)["builds"];
  if (!Array.isArray(buildsRaw)) {
    return { upserted: 0, bytes, maxNum: lastSeen };
  }
  let maxNum = lastSeen;
  let upserted = 0;
  for (const br of buildsRaw) {
    const r = upsertJenkinsBuildRowIfNew(ctx, job, br, lastSeen, floorMs, now);
    if (r === null) {
      continue;
    }
    upserted += 1;
    if (r.num > maxNum) {
      maxNum = r.num;
    }
  }
  return { upserted, bytes, maxNum };
}

export async function runJenkinsSyncAfterAuth(
  ctx: SyncContext,
  cursor: string | null,
  base: string,
  auth: string,
  initialSyncDepthDays: number,
  t0: number,
): Promise<SyncResult> {
  const prev = decodeCursor(cursor) ?? { jobs: {} };
  const nextJobs: Record<string, number> = { ...prev.jobs };
  let upserted = 0;
  let bytes = 0;

  await ctx.rateLimiter.acquire("jenkins");

  const jobsUrl = `${base}/api/json?tree=${encodeURIComponent(JENKINS_JOBS_API_TREE)}`;
  const jobsRes = await jenkinsGetJson(jobsUrl, auth);
  bytes += jobsRes.text.length;
  if (!jobsRes.ok || jobsRes.json === null || typeof jobsRes.json !== "object") {
    ctx.logger.warn(
      { serviceId: SERVICE_ID, status: jobsRes.status },
      "jenkins sync: failed to list jobs",
    );
    throw jobsRes.ok
      ? unreadableAnswer("jenkins jobs", jobsRes.text)
      : httpFailed("jenkins jobs", jobsRes.status);
  }

  const jobsRoot = jobsRes.json as Record<string, unknown>;
  const jobsArr = jobsRoot["jobs"];
  const flat: { fullName: string; url?: string }[] = [];
  flattenJenkinsApiJobs(
    Array.isArray(jobsArr) ? (jobsArr as JenkinsApiJobNode[]) : undefined,
    flat,
  );

  const now = Date.now();
  const floorMs = now - initialSyncDepthDays * 86_400_000;

  const CHUNK_SIZE = 10;
  for (let i = 0; i < flat.length; i += CHUNK_SIZE) {
    const chunk = flat.slice(i, i + CHUNK_SIZE);
    const chunkSyncs = chunk.map(async (job) => {
      const lastSeen = nextJobs[job.fullName] ?? 0;
      const r = await syncJenkinsJobBuilds(ctx, job, base, auth, lastSeen, floorMs, now);
      return { job, r };
    });
    const results = await Promise.all(chunkSyncs); // NOSONAR S9382: bounded concurrency by design - each chunk's jobs run concurrently and chunks run one after another, so the Jenkins server never sees more than CHUNK_SIZE requests at once

    for (const { job, r } of results) {
      bytes += r.bytes;
      upserted += r.upserted;
      nextJobs[job.fullName] = r.maxNum;
    }
  }

  return syncPassCursorSuccess(t0, bytes, encodeCursor({ jobs: nextJobs }), upserted);
}
