import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "../connectors/connector-sync-test-helpers.ts";
import { createFilesystemV2Syncable } from "../connectors/filesystem-v2-sync.ts";
import { buildGitCommitMetadata } from "../connectors/git-commit-meta.ts";
import { runExpert } from "./expert.ts";
import { makePopulatedDb } from "./testing/expert.test-helpers.ts";

describe("runExpert — subBlame (filesystem git_commit lane)", () => {
  function insertCommit(
    db: Database,
    opts: { id: string; title: string; sha: string; authorId: string | null; email?: string },
  ): void {
    const now = Date.now();
    const metadata = buildGitCommitMetadata(
      { repoRoot: "/r", sha: opts.sha },
      { authorEmail: opts.email },
    );
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, author_id, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        opts.id,
        "filesystem",
        "git_commit",
        opts.id,
        opts.title,
        opts.sha,
        now,
        now,
        opts.authorId,
        JSON.stringify(metadata),
      ],
    );
  }

  test("subBlame credits the resolved author of a matching filesystem commit", async () => {
    const db = makePopulatedDb();
    db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:alice", "Alice"]);
    insertCommit(db, {
      id: "fs:c1",
      title: "Fix retry loop",
      sha: "a".repeat(40),
      authorId: "person:alice",
      email: "alice@example.com",
    });
    insertCommit(db, {
      id: "fs:c2",
      title: "Tidy retry backoff",
      sha: "b".repeat(40),
      authorId: "person:alice",
      email: "alice@example.com",
    });
    const brief = await runExpert(
      { topicOrFile: "retry" },
      { db, notify: () => {}, sessionId: "s-blame" },
    );
    const alice = brief.ranked.find((r) => r.personId === "person:alice");
    expect(alice).toBeDefined();
    expect(alice?.evidence.some((e) => e.type === "commit_authored")).toBe(true);
    expect(alice?.evidence.filter((e) => e.type === "commit_authored")).toHaveLength(2);
    db.close();
  });

  test("commits with no resolved author report missing_user_identity", async () => {
    const db = makePopulatedDb();
    // A pre-A1 row: no author_id, no author_email in metadata.
    insertCommit(db, { id: "fs:c1", title: "Fix retry loop", sha: "a".repeat(40), authorId: null });
    const brief = await runExpert(
      { topicOrFile: "retry" },
      { db, notify: () => {}, sessionId: "s-blame-noid" },
    );
    const gap = brief.gaps.find(
      (g) => g.category === "missing_user_identity" && g.detail.includes("commit"),
    );
    expect(gap).toBeDefined();
    expect(gap?.remediation).toContain("nimbus index rebody --service filesystem");
    expect(gap?.detail).toContain("empty author email");
    expect(gap?.detail).not.toContain("matches no known person");
    expect(gap?.remediation).toContain("newest 40 per root");
    db.close();
  });

  test("no indexed commits reports missing_entity_type naming git_aware", async () => {
    const db = makePopulatedDb();
    const brief = await runExpert(
      { topicOrFile: "retry" },
      { db, notify: () => {}, sessionId: "s-blame-none" },
    );
    const gap = brief.gaps.find(
      (g) => g.category === "missing_entity_type" && g.remediation?.includes("git_aware") === true,
    );
    expect(gap).toBeDefined();
    db.close();
  });

  test("a legacy github/commit row is no longer read (no writer produces it)", async () => {
    const db = makePopulatedDb();
    const now = Date.now();
    db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:alice", "Alice"]);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, author_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ["github:commit:1", "github", "commit", "c1", "auth fix", now, now, "person:alice"],
    );
    const brief = await runExpert(
      { topicOrFile: "auth" },
      { db, notify: () => {}, sessionId: "s-blame-legacy" },
    );
    expect(brief.ranked.some((r) => r.evidence.some((e) => e.type === "commit_authored"))).toBe(
      false,
    );
    db.close();
  });
});

describe("runExpert — subBlame over a real git repo synced by the filesystem connector", () => {
  test("the person resolved from user.email is returned", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-expert-git-"));
    const db = createMemoryIndexDb();
    try {
      const git = async (...args: string[]): Promise<number> => {
        const proc = Bun.spawn(["git", "-C", dir, ...args], {
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } as Record<string, string>,
          stdout: "pipe",
          stderr: "pipe",
          windowsHide: true,
        });
        return await proc.exited;
      };
      await git("init", "-q", "-b", "main");
      await git("config", "user.email", "grace@example.com");
      await git("config", "user.name", "Grace");
      writeFileSync(join(dir, "README.md"), "hello\n");
      await git("add", "README.md");
      await git("commit", "-q", "-m", "stabilise zebra scheduler");

      const sync = createFilesystemV2Syncable({
        roots: [
          {
            path: dir,
            gitAware: true,
            codeIndex: false,
            dependencyGraph: false,
            mediaIndex: false,
            exclude: ["node_modules", ".git"],
          },
        ],
      });
      await sync.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "filesystem"), null);
      const authorId = (
        db
          .query("SELECT author_id FROM item WHERE service = 'filesystem' AND type = 'git_commit'")
          .get() as { author_id: string | null } | null
      )?.author_id;
      expect(authorId).not.toBeNull();

      const brief = await runExpert(
        { topicOrFile: "zebra" },
        { db, notify: () => {}, sessionId: "s-real-git" },
      );
      expect(brief.ranked[0]?.personId).toBe(authorId as string);
      expect(brief.ranked[0]?.evidence.some((e) => e.type === "commit_authored")).toBe(true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Placeholder afterEach — no global state is mutated in these tests.
afterEach(() => {});
