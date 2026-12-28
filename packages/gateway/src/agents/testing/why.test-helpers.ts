import { Database } from "bun:sqlite";
import * as path from "node:path";
import type { NimbusFilesystemRootToml } from "../../config/filesystem-toml.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { upsertBlameLines } from "../../security/blame-store.ts";
import type { runWhy } from "../why.ts";

export const HOUR = 60 * 60 * 1000;
export const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
export const ROOT = path.resolve(path.join(path.sep, "work", "repo"));
const roots: NimbusFilesystemRootToml[] = [
  {
    path: ROOT,
    gitAware: true,
    codeIndex: true,
    dependencyGraph: true,
    mediaIndex: false,
    exclude: [],
  },
];

export function freshDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

export function ctxFor(db: Database): Parameters<typeof runWhy>[1] {
  return { db, roots, notify: () => {}, sessionId: "why-test-1" };
}

export function refAt(line: number): string {
  return `${path.join(ROOT, "src", "retry.ts")}:${line}`;
}

type FixtureParts = {
  commit?: boolean;
  issue?: boolean;
  pr?: boolean;
  // `authorTimeMs` omitted defaults to a real timestamp; `null` is
  // deliberately distinct from "omitted" — it seeds a blame row with no
  // `author-time` line, the real shape `parseBlamePorcelain` produces
  // (`blame-store.ts:36,47`).
  blame?: { lineNo: number; authorTimeMs?: number | null };
};

/**
 * Shared fixture builder — connector-verbatim literals copied from Task 5's
 * `why-peek.test.ts` `seededDb()` (commit item, linear issue NIM-88, github
 * PR #412 referencing NIM-88 with `merge_commit_sha`, blame row). The issue
 * MUST be upserted before the PR: `syncPrGraph`'s `resolves` edge only wires
 * against issue entities that already exist in `graph_entity` at PR-sync time.
 */
export function seedWhyFixture(db: Database, parts: FixtureParts): void {
  const t = Date.now();

  if (parts.issue === true) {
    upsertIndexedItem(db, {
      service: "linear",
      type: "issue",
      externalId: "NIM-88",
      title: "Retry backoff is wrong",
      bodyPreview: "",
      url: "https://linear.app/acme/issue/NIM-88",
      modifiedAt: t,
      syncedAt: t,
      metadata: {},
    });
  }

  if (parts.commit === true) {
    // filesystem git_commit item — copied verbatim from filesystem-v2-sync.ts:194-209.
    upsertIndexedItem(db, {
      service: "filesystem",
      type: "git_commit",
      externalId: `${SHA}_r1`,
      title: "Fix retry backoff",
      bodyPreview: SHA,
      modifiedAt: t,
      syncedAt: t,
      metadata: { repoRoot: ROOT, sha: SHA, subject: "Fix retry backoff" },
    });
  }

  if (parts.pr === true) {
    // github PR — externalId/metadata shape from github-sync.ts.
    upsertIndexedItem(db, {
      service: "github",
      type: "pr",
      externalId: "acme/app#412",
      title: "Fix retry backoff",
      bodyPreview: "part of NIM-88",
      url: "https://github.com/acme/app/pull/412",
      modifiedAt: t,
      syncedAt: t,
      metadata: {
        number: 412,
        repo: "acme/app",
        state: "merged",
        draft: false,
        merged: true,
        merge_commit_sha: SHA,
      },
    });
  }

  if (parts.blame !== undefined) {
    upsertBlameLines(db, ROOT, "src/retry.ts", [
      {
        lineNo: parts.blame.lineNo,
        commitSha: SHA,
        authorName: "alice",
        authorEmail: "alice@example.com",
        authorTimeMs:
          parts.blame.authorTimeMs === undefined ? 1_700_000_000_000 : parts.blame.authorTimeMs,
      },
    ]);
  }
}
