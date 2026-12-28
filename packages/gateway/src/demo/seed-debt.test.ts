import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";

import { loadNimbusFilesystemRootsFromConfigDir } from "../config/filesystem-toml.ts";
import { readEvidence } from "../debt/debt-evidence.ts";
import type { DebtResult } from "../debt/debt-types.ts";
import { engineForConfigDir } from "../incident/__fixtures__/test-engine.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { dispatchIncidentRpc } from "../ipc/incident-rpc.ts";
import { DEBT_STORIES } from "./corpus/acme-debt.ts";
import { DAY } from "./corpus/types.ts";
import { seedDemoCorpus } from "./seed.ts";
import {
  fileAsOf,
  noConfigFile,
  type ReplayCommit,
  replayOrder,
  writeGitHistory,
} from "./seed-debt-git.ts";
import { findPerson } from "./seed-rows.ts";

let dbs: Database[] = [];
let roots: string[] = [];

afterEach(() => {
  for (const db of dbs) db.close();
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  dbs = [];
  roots = [];
});

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
}

const NOW = Date.parse("2026-12-22T12:00:00Z");

async function seeded(): Promise<{ db: Database; configDir: string; workspace: string }> {
  const root = tempDir("nimbus-demo-debt-");
  const configDir = join(root, "config");
  const dataDir = join(root, "data");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  dbs.push(db);
  const r = await seedDemoCorpus(db, { configDir, dataDir, nowMs: NOW });
  return { db, configDir, workspace: r.workspaceRoot };
}

async function debt(db: Database, configDir: string, params: object): Promise<DebtResult> {
  const got = (await dispatchIncidentRpc(
    "incident.debt",
    params,
    {
      db,
      engine: engineForConfigDir(db, configDir),
      dependsOn: () => new Map(),
      debt: {
        roots: () =>
          loadNimbusFilesystemRootsFromConfigDir(configDir).map((r) => ({
            path: r.path,
            gitAware: true,
          })),
        now: () => NOW,
      },
    },
    { kind: "ui" },
  )) as { kind: "hit"; value: DebtResult };
  return got.value;
}

describe("demo incident debt", () => {
  test("every story incident is assembled with its pull request in the change lane", async () => {
    const { db } = await seeded();
    const ev = readEvidence(db, NOW, 365);
    const byTitle = new Map(ev.rows.map((r) => [r.incident.title, r.path]));
    for (const story of DEBT_STORIES) {
      for (const ep of story.episodes) {
        expect(byTitle.get(ep.incidentTitle)).toBe(story.path);
      }
    }
  });

  test("the last 90 days, untouched for 30, list refunds.ts's symbols, twice incident-linked", async () => {
    const { db, configDir } = await seeded();
    const r = await debt(db, configDir, { since: 90, untouched: 30 });
    expect(r.status).toBe("ok");
    expect(new Set(r.symbols.map((s) => s.file))).toEqual(new Set(["src/charges/refunds.ts"]));
    expect(r.symbols.map((s) => s.name).sort()).toEqual([
      "issueRefund",
      "refundWindowOpen",
      "settledAmount",
    ]);
    for (const s of r.symbols) {
      expect(s.incidentCount).toBe(2);
      expect(s.lastTouchMs).toBe(NOW - 50 * DAY);
    }
  });

  test("the defaults (a year, untouched for 180 days) list schedule.ts's symbols instead", async () => {
    const { db, configDir } = await seeded();
    const r = await debt(db, configDir, {});
    expect(r.status).toBe("ok");
    expect(new Set(r.symbols.map((s) => s.file))).toEqual(new Set(["src/payouts/schedule.ts"]));
    expect(r.symbols.every((s) => s.lastTouchMs === NOW - 220 * DAY)).toBe(true);
  });

  test("the replayed repository leaves every file as the corpus has it", async () => {
    const { workspace } = await seeded();
    expect(existsSync(join(workspace, ".git"))).toBe(true);
    for (const story of DEBT_STORIES) {
      const text = readFileSync(join(workspace, ...story.path.split("/")), "utf8");
      expect(text).toBe(`${story.lines.join("\n")}\n`);
    }
  });
});

describe("writeGitHistory", () => {
  const commits: ReplayCommit[] = [
    { id: "b", subject: "second", authorName: "B", authorEmail: "b@x.example", timeMs: 2_000 },
    { id: "a", subject: "first", authorName: "A", authorEmail: "a@x.example", timeMs: 1_000 },
  ];
  const file = { path: "f.ts", lines: ["one", "two", "three"], blame: ["a", "b", "a"] };

  test("orders by time and writes each commit's lines as of that commit", () => {
    const order = new Map(replayOrder(commits).map((c, i) => [c.id, i]));
    expect(replayOrder(commits).map((c) => c.id)).toEqual(["a", "b"]);
    expect(fileAsOf(file, order, 0)).toBe("one\nthree\n");
    expect(fileAsOf(file, order, 1)).toBe("one\ntwo\nthree\n");
  });

  test("a line blaming an unknown commit is refused before git runs", async () => {
    const root = tempDir("nimbus-replay-");
    const bad = { ...file, blame: ["a", "zz", "a"] };
    await expect(writeGitHistory(root, commits, [bad], "https://x.example/r.git")).rejects.toThrow(
      "unknown commit zz",
    );
  });

  test("when git cannot start, it reports false and leaves the files as the corpus has them", async () => {
    const root = tempDir("nimbus-replay-");
    const spawn = (() => {
      throw new Error("git unavailable");
    }) as unknown as typeof Bun.spawn;
    const ok = await writeGitHistory(root, commits, [file], "https://x.example/r.git", spawn);
    expect(ok).toBe(false);
    expect(existsSync(join(root, ".git"))).toBe(false);
    expect(readFileSync(join(root, "f.ts"), "utf8")).toBe("one\ntwo\nthree\n");
  });

  test("a line no commit wrote is never written, and a file with no lines yet is empty", () => {
    const order = new Map(replayOrder(commits).map((c, i) => [c.id, i]));
    expect(fileAsOf({ ...file, blame: ["a"] }, order, 1)).toBe("one\n");
    expect(fileAsOf(file, order, -1)).toBe("");
  });

  test("commits made at the same moment are ordered by id", () => {
    const same = commits.map((c) => ({ ...c, timeMs: 5 }));
    expect(replayOrder([...same, ...same]).map((c) => c.id)).toEqual(["a", "a", "b", "b"]);
  });

  test("git's null config file is NUL on Windows and the null device elsewhere", () => {
    expect(noConfigFile("win32")).toBe("NUL");
    expect(noConfigFile("linux")).toBe(devNull);
  });

  test("a git command that exits non-zero ends the replay with no repository left", async () => {
    const root = tempDir("nimbus-replay-");
    const spawn = (() => ({ exited: Promise.resolve(1) })) as unknown as typeof Bun.spawn;
    expect(await writeGitHistory(root, commits, [file], "https://x.example/r.git", spawn)).toBe(
      false,
    );
    expect(existsSync(join(root, ".git"))).toBe(false);
  });

  test("a commit no line blames is skipped, and the replay still succeeds", async () => {
    const root = tempDir("nimbus-replay-");
    const idle: ReplayCommit = { ...commits[0]!, id: "c", timeMs: 3_000 };
    expect(await writeGitHistory(root, [...commits, idle], [file], "https://x.example/r.git")).toBe(
      true,
    );
    expect(readFileSync(join(root, "f.ts"), "utf8")).toBe("one\ntwo\nthree\n");
  });
});

test("a story naming a person the corpus lacks is refused", () => {
  expect(() => findPerson([], "nobody")).toThrow('unknown person key "nobody"');
});
