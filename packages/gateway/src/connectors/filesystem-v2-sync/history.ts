// A root's git commits as indexed rows.

import type { SyncContext } from "../../sync/types.ts";
import { buildGitCommitMetadata } from "../git-commit-meta.ts";
import { gitLogRecords } from "./git.ts";
import { isGitRepo } from "./roots.ts";

// Declared here too: the index-lane census resolves a service name within one file only.
const SERVICE_ID = "filesystem";

/**
 * Indexes the root's recent commits, skipping the whole list when HEAD has not moved.
 *
 * `nextTips` was RECORDED on every run and never READ back, so the cursor field that exists to
 * prevent this was inert and all 40 commits were re-upserted every tick whether or not anything
 * had been committed. Found by benchmarking the code-symbol gate against a real repo: that gate
 * correctly skipped all 120 files while the run still reported 40 upserts, all of them here.
 *
 * The `git log` itself still runs — it is one cheap subprocess, and it is also how HEAD is
 * learned. What it no longer does is rewrite 40 byte-identical rows behind it.
 */
export async function syncFilesystemGitCommits(
  ctx: SyncContext,
  root: string,
  rk: string,
  now: number,
  nextTips: Record<string, string>,
  prevTip: string | undefined,
): Promise<{ upserted: number; bytes: number; found: number }> {
  if (!isGitRepo(root)) {
    return { upserted: 0, bytes: 0, found: 0 };
  }
  const commits = await gitLogRecords(root, 40);
  const head = commits[0]?.sha;
  if (head !== undefined && head === prevTip) {
    // HEAD is where we left it, so the 40 rows below would be byte-identical. Keep the tip so
    // the next run compares against the same value.
    nextTips[`git:${root}`] = head;
    return { upserted: 0, bytes: 0, found: commits.length };
  }
  let upserted = 0;
  const bytes = commits.length * 80;
  for (const c of commits) {
    const externalId = `${c.sha}_${rk}`;
    const authorId =
      c.authorEmail === ""
        ? null
        : ctx.resolvePerson({
            canonicalEmail: c.authorEmail,
            ...(c.authorName === "" ? {} : { displayName: c.authorName }),
          });
    ctx.upsertItem({
      service: SERVICE_ID,
      type: "git_commit",
      externalId,
      title: c.subject.length > 200 ? c.subject.slice(0, 200) : c.subject,
      bodyPreview: c.sha,
      url: null,
      canonicalUrl: null,
      modifiedAt: c.ct,
      authorId,
      metadata: buildGitCommitMetadata(
        { repoRoot: root, sha: c.sha, subject: c.subject },
        { authorEmail: c.authorEmail },
      ),
      pinned: false,
      syncedAt: now,
    });
    upserted += 1;
  }
  if (commits.length > 0 && commits[0] !== undefined) {
    nextTips[`git:${root}`] = commits[0].sha;
  }
  return { upserted, bytes, found: commits.length };
}
