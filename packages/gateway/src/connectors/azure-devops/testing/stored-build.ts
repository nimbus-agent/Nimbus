/** Builds written into an index as the sync writes them, for the tests of what reads them. */

import type { Database } from "bun:sqlite";
import { listedBuild, upsertBuild } from "../build-row.ts";
import { adoContext } from "./fake-azure-devops.ts";

const PROJECT = { id: "p-pay", name: "Payments" };

type StoredBuild = {
  readonly id: number;
  /** When it was asked for: that is the time it is filed under. */
  readonly at: number;
  readonly sha?: string;
  /** `<owner>/<name>` on GitHub. */
  readonly repo?: string;
  readonly result?: string;
  /** What else Azure DevOps says of it. */
  readonly raw?: Record<string, unknown>;
};

/** Builds of code that no service names, written fast. */
export function storeManyBuilds(db: Database, count: number, at: number): void {
  const metadata = JSON.stringify({
    conclusion: "success",
    repo: "acme/big/other",
    branch: "main",
  });
  db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, metadata)
     SELECT 'azure_devops:many-' || i, 'azure_devops', 'ci_run', 'many-' || i, 'Build', ?, ?, ? FROM n`,
    [count, at, at, metadata],
  );
}

/** Stores one build of `main`, of code on GitHub when nothing else is said; the row's id. */
export function storeBuild(db: Database, build: StoredBuild): string {
  const { id, at, sha = "a".repeat(40), repo = "org/repo", result = "succeeded" } = build;
  const listed = listedBuild(
    {
      id,
      buildNumber: String(id),
      status: "completed",
      result,
      reason: "individualCI",
      queueTime: new Date(at).toISOString(),
      finishTime: new Date(at + 60_000).toISOString(),
      sourceBranch: "refs/heads/main",
      sourceVersion: sha,
      definition: { name: "Deploy shop", path: "\\" },
      repository: { id: repo, type: "GitHub", url: `https://github.com/${repo}` },
      ...build.raw,
    },
    { org: "acme", project: PROJECT, projects: [PROJECT] },
  );
  if (listed === null) throw new Error("no build");
  upsertBuild(adoContext(undefined, db).ctx, listed, at);
  return `azure_devops:${listed.externalId}`;
}
