import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import { AnnotateError } from "../deployment/annotate.ts";
import { buildAcmeCorpus } from "./corpus/acme.ts";
import { DAY, type DemoPerson } from "./corpus/types.ts";
import { DEMO_SEED_MARKER, seedDemoCorpus } from "./seed.ts";
import { count, setupSeedTests } from "./testing/seed.test-helpers.ts";

const { fresh } = setupSeedTests();

// The seeder's referential-integrity guards. `buildAcmeCorpus()` hands back the module's own
// `people` / `files` arrays (and the same file, message and story-deploy objects), so a test can
// break the corpus for the duration of ONE seed call and restore it in `finally`. Each guard must
// fail LOUD with a message naming the broken reference — and, because every guard runs in ONE
// validation pass before any write, leave NOTHING behind: an empty index, no workspace files, no
// demo `nimbus.toml`, no seed marker.
describe("seedDemoCorpus corpus-integrity guards", () => {
  function withCorpusEdit(edit: () => () => void, run: () => Promise<void>): Promise<void> {
    const restore = edit();
    return run().finally(restore);
  }

  /** The validation pass ran before every write: nothing in the index, nothing on disk. */
  function expectNothingWritten(db: Database, configDir: string, dataDir: string): void {
    for (const table of ["item", "person", "git_blame_line", "deployment_items", "sync_state"]) {
      expect(count(db, `SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
    }
    expect(existsSync(join(dirname(dataDir), "workspace"))).toBe(false);
    expect(existsSync(join(configDir, "nimbus.toml"))).toBe(false);
    expect(existsSync(join(dataDir, DEMO_SEED_MARKER))).toBe(false);
  }

  test("an unknown person key (the persona itself) refuses, and nothing is written", async () => {
    const { db, configDir, dataDir } = fresh();
    const people = buildAcmeCorpus().people as DemoPerson[];
    const idx = people.findIndex((p) => p.key === "sam");
    expect(idx).toBeGreaterThan(-1);
    await withCorpusEdit(
      () => {
        const [removed] = people.splice(idx, 1);
        return () => {
          if (removed !== undefined) people.splice(idx, 0, removed);
        };
      },
      async () => {
        await expect(
          seedDemoCorpus(db, { configDir, dataDir, nowMs: 5 * DAY * 365 }),
        ).rejects.toThrow('demo seed: unknown person key "sam"');
      },
    );
    expectNothingWritten(db, configDir, dataDir);
  });

  test("an item naming an unknown author refuses, and nothing is written", async () => {
    const { db, configDir, dataDir } = fresh();
    const message = buildAcmeCorpus().messages.find((m) => m.authorKey !== undefined);
    const original = message?.authorKey;
    if (message === undefined || original === undefined) {
      throw new Error("corpus has no authored message");
    }
    const mutable = message as { authorKey: string };
    await withCorpusEdit(
      () => {
        mutable.authorKey = "nobody";
        return () => {
          mutable.authorKey = original;
        };
      },
      async () => {
        await expect(
          seedDemoCorpus(db, { configDir, dataDir, nowMs: 5 * DAY * 365 }),
        ).rejects.toThrow('demo seed: unknown person key "nobody"');
      },
    );
    expectNothingWritten(db, configDir, dataDir);
  });

  test("a file line with no blame entry refuses, naming the file and line, and nothing is written", async () => {
    const { db, configDir, dataDir } = fresh();
    const file = buildAcmeCorpus().files[0];
    if (file === undefined) throw new Error("corpus has no files");
    const blame = file.blame as string[];
    await withCorpusEdit(
      () => {
        const last = blame.pop();
        return () => {
          if (last !== undefined) blame.push(last);
        };
      },
      async () => {
        await expect(
          seedDemoCorpus(db, { configDir, dataDir, nowMs: 5 * DAY * 365 }),
        ).rejects.toThrow(
          `demo seed: ${file.path} has no blame entry for line ${String(file.lines.length)}`,
        );
      },
    );
    expectNothingWritten(db, configDir, dataDir);
  });

  test("surplus blame entries past the last line refuse, and nothing is written", async () => {
    const { db, configDir, dataDir } = fresh();
    const file = buildAcmeCorpus().files[0];
    if (file === undefined) throw new Error("corpus has no files");
    const blame = file.blame as string[];
    await withCorpusEdit(
      () => {
        blame.push(blame[0] ?? "");
        return () => {
          blame.pop();
        };
      },
      async () => {
        await expect(
          seedDemoCorpus(db, { configDir, dataDir, nowMs: 5 * DAY * 365 }),
        ).rejects.toThrow(
          `demo seed: ${file.path} has ${String(file.lines.length + 1)} blame entries for ${String(file.lines.length)} lines`,
        );
      },
    );
    expectNothingWritten(db, configDir, dataDir);
  });

  test("a blame entry naming an unknown commit refuses, naming the sha, and nothing is written", async () => {
    const { db, configDir, dataDir } = fresh();
    const file = buildAcmeCorpus().files[0];
    if (file === undefined) throw new Error("corpus has no files");
    const blame = file.blame as string[];
    const bogus = "f".repeat(40);
    await withCorpusEdit(
      () => {
        const original = blame[0];
        blame[0] = bogus;
        return () => {
          if (original !== undefined) blame[0] = original;
        };
      },
      async () => {
        await expect(
          seedDemoCorpus(db, { configDir, dataDir, nowMs: 5 * DAY * 365 }),
        ).rejects.toThrow(`demo seed: ${file.path} blames unknown commit ${bogus}`);
      },
    );
    expectNothingWritten(db, configDir, dataDir);
  });

  test("a deployment sha outside annotateDeployment's format contract refuses, and nothing is written", async () => {
    const { db, configDir, dataDir } = fresh();
    // The story deploy is the corpus's own object (the background ones are rebuilt per call).
    const deploy = buildAcmeCorpus().deployments.at(-1);
    if (deploy === undefined) throw new Error("corpus has no deployments");
    const mutable = deploy as { sha: string };
    await withCorpusEdit(
      () => {
        const original = mutable.sha;
        mutable.sha = "not-a-sha";
        return () => {
          mutable.sha = original;
        };
      },
      async () => {
        const err = await seedDemoCorpus(db, { configDir, dataDir, nowMs: 5 * DAY * 365 }).then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(AnnotateError);
        expect((err as Error).message).toBe("sha must be 7..64 lowercase hex chars");
      },
    );
    expectNothingWritten(db, configDir, dataDir);
  });

  test("a deployment sha need not be a corpus commit — background deployments use generated shas", () => {
    const corpus = buildAcmeCorpus();
    const commitShas = new Set(corpus.commits.map((c) => c.sha));
    expect(corpus.deployments.some((d) => !commitShas.has(d.sha))).toBe(true);
  });

  test("the corpus is restored after each guard case — a normal seed still succeeds", async () => {
    const { db, configDir, dataDir } = fresh();
    const r = await seedDemoCorpus(db, { configDir, dataDir, nowMs: 5 * DAY * 365 });
    expect(r.counts.people).toBe(8);
  });
});
