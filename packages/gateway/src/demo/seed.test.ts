import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { runDecisions } from "../agents/decisions.ts";
import { loadNimbusFilesystemRootsFromConfigDir } from "../config/filesystem-toml.ts";
import { loadNimbusDecisionsFromConfigDir } from "../config/nimbus-toml/briefs-glossary-decisions.ts";
import { loadNimbusServiceConfigsFromConfigDir } from "../config/nimbus-toml.ts";
import { PR_META_VERSION } from "../connectors/pr-meta.ts";
import { AnnotateError } from "../deployment/annotate.ts";
import { engineForConfigDir } from "../incident/__fixtures__/test-engine.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { queryOncallNow } from "../index/oncall-now-query.ts";
import { dispatchIncidentRpc } from "../ipc/incident-rpc.ts";
import {
  assembleOncallPushRuntime as assembleRuntime,
  type OncallPushBootDeps,
  type OncallPushRuntime,
} from "../oncall-push/push-runtime.ts";
import { NO_NOTIFIER_REASON } from "../oncall-push/push-sinks.ts";
import { createUnimplementedNotifications } from "../platform/assemble.ts";
import { BUILTIN_SOURCE_MAPPING } from "../sources/source-mapping.ts";
import { buildAcmeCorpus } from "./corpus/acme.ts";
import { DAY, type DemoPerson, MINUTE } from "./corpus/types.ts";
import { DEMO_SEED_MARKER, DemoSeedRefusedError, fireDemoPage, seedDemoCorpus } from "./seed.ts";

let dbs: Database[] = [];
let roots: string[] = [];

// Every runtime a test assembles is stopped, so its live `enabled` reader never outlives it.
const runtimes: OncallPushRuntime[] = [];
function assembleOncallPushRuntime(deps: OncallPushBootDeps): OncallPushRuntime {
  const rt = assembleRuntime(deps);
  runtimes.push(rt);
  return rt;
}

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.stop();
  for (const db of dbs) db.close();
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  dbs = [];
  roots = [];
});

function fresh(): { db: Database; configDir: string; dataDir: string } {
  const root = mkdtempSync(join(tmpdir(), "nimbus-demo-seed-"));
  roots.push(root);
  const configDir = join(root, "config");
  const dataDir = join(root, "data");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  dbs.push(db);
  return { db, configDir, dataDir };
}

function count(db: Database, sql: string, params: unknown[] = []): number {
  const row = db.query(sql).get(...(params as [])) as { n: number } | null;
  return row?.n ?? 0;
}

describe("seedDemoCorpus", () => {
  test("the seeded decisions clear the default [decisions].min_confidence and are not stored twice (BUG-14)", async () => {
    const { db, configDir, dataDir } = fresh();
    // `runDecisions` reads `Date.now()` for its window, so the corpus is seeded relative to now.
    await seedDemoCorpus(db, { configDir, dataDir, nowMs: Date.now() });
    const floor = loadNimbusDecisionsFromConfigDir(configDir).minConfidence;
    const brief = await runDecisions(
      { sinceMs: 90 * DAY },
      {
        db,
        notify: () => {},
        sessionId: "demo-seed-test",
        mapping: BUILTIN_SOURCE_MAPPING,
        defaultMinConfidence: floor,
      },
    );
    expect(brief.entries.length).toBeGreaterThan(0);
    // Two decisions in the corpus, one row each: a truncated title used to be mined as a second row.
    expect(count(db, "SELECT COUNT(*) AS n FROM decision_record")).toBe(2);
    expect(brief.entries.every((e) => !e.statement.endsWith("...."))).toBe(true);
  });

  test("seeds people, items, blame, deployments, and writes the demo nimbus.toml + marker", async () => {
    const { db, configDir, dataDir } = fresh();
    const nowMs = 5 * DAY * 365;
    const r = await seedDemoCorpus(db, { configDir, dataDir, nowMs });
    expect(r.counts.people).toBe(8);
    expect(count(db, "SELECT COUNT(*) AS n FROM item")).toBeGreaterThan(80);
    expect(count(db, "SELECT COUNT(*) AS n FROM git_blame_line")).toBeGreaterThan(40);
    expect(count(db, "SELECT COUNT(*) AS n FROM deployment_items")).toBe(r.counts.deployments);
    // `counts.items` excludes deployments (which `annotateDeployment` also writes as `item` rows)
    // and the extraction passes' own derived rows (the glossary pass indexes its terms as
    // `nimbus:glossary_term` items) — pinned so the `DemoSeedResult.counts` doc comment cannot
    // drift from what it describes.
    expect(count(db, "SELECT COUNT(*) AS n FROM item WHERE service != 'nimbus'")).toBe(
      r.counts.items + r.counts.deployments,
    );
    expect(count(db, "SELECT COUNT(*) AS n FROM item WHERE service = 'nimbus'")).toBeGreaterThan(0);
    // The tour is the same `TourStep[]` shape `tour.plan` returns for `nimbus wow`, always with
    // `demo: true`: `command` carries `--demo` (it is printed for the user to paste) and `args`
    // — what the runner actually executes — never does.
    expect(r.tour.map((s) => s.kind)).toEqual(["oncall", "why", "owners"]);
    expect(r.tour.map((s) => s.command)).toEqual([
      "nimbus --demo oncall pushed",
      "nimbus --demo why src/retry/backoff.ts:42",
      "nimbus --demo owners src/retry",
    ]);
    for (const s of r.tour) expect(s.args).not.toContain("--demo");

    // The files `why` needs on disk exist under the configured root, read back through the real loader.
    const [root] = loadNimbusFilesystemRootsFromConfigDir(configDir);
    expect(root?.path).toBe(r.workspaceRoot);
    expect(existsSync(join(r.workspaceRoot, "src", "retry", "backoff.ts"))).toBe(true);

    // The demo config parses through the REAL loaders (unknown keys would throw).
    const services = loadNimbusServiceConfigsFromConfigDir(configDir);
    expect([...services.keys()].sort()).toEqual([
      "checkout-web",
      "ledger-worker",
      "payment-service",
    ]);
    const toml = readFileSync(join(configDir, "nimbus.toml"), "utf8");
    expect(toml).toContain("me_person_id");
    expect(toml).toMatch(/\[embedding\][\s\S]*enabled = false/);
    expect(toml).toMatch(/\[oncall\.push\]\s*\nenabled = true/);

    const marker = JSON.parse(readFileSync(join(dataDir, DEMO_SEED_MARKER), "utf8")) as unknown;
    expect(marker).toEqual({ corpus: "acme", version: 1, seededAtMs: nowMs });
  });

  test("the paging incident is NOT seeded; firePage writes it, pushes ONE brief, then the chatter", async () => {
    const { db, configDir, dataDir } = fresh();
    const nowMs = Date.now();
    await seedDemoCorpus(db, { configDir, dataDir, nowMs });
    expect(count(db, "SELECT COUNT(*) AS n FROM item WHERE id = 'pagerduty:PDEMO412'")).toBe(0);

    // The runtime boots AFTER the seed, as the real gateway does after `nimbus demo`'s restart.
    const engine = engineForConfigDir(db, configDir, () => nowMs + 5_000);
    const rt = assembleOncallPushRuntime({
      records: engine,
      settleImmediately: true,
      db,
      configDir,
      notifications: { show: () => {} },
      logger: { error: () => {} },
      now: () => nowMs + 5_000,
    });
    expect(rt.isEnabled()).toBe(true); // writeDemoConfig enabled it
    expect(rt.store.enabledAt()).toBe(nowMs + 5_000); // boot reconcile, before the page

    const r = await fireDemoPage(db, rt, configDir, nowMs + 10_000);
    expect(r.incidentId).toBe("pagerduty:PDEMO412");
    expect(r.push).toMatchObject({ selected: 1, ok: 1, failed: 0 });
    const brief = rt.store.get("pagerduty:PDEMO412");
    expect(brief?.briefMarkdown).toContain("payment-service");
    expect(brief?.briefMarkdown).toContain("412");
    // The demo links its data as a real gateway does, so the brief finds what the deploy shipped, what
    // built it and what happened on the service before.
    for (const linked of [
      "the graph also links this deployment to the alert",
      "(rule: graph:deployed+merged_as)",
      "CI run: Deploy production, success",
      "payment-service: charge latency p99 above 4s",
    ]) {
      expect(brief?.briefMarkdown).toContain(linked);
    }
    // The chatter is written AFTER the brief was assembled, so the pushed brief cannot quote it…
    expect(brief?.briefMarkdown).not.toContain("Looking now");
    // …but it is in the index for any later `nimbus oncall --incident`.
    expect(
      count(db, "SELECT COUNT(*) AS n FROM item WHERE body_preview LIKE '%Looking now%'"),
    ).toBe(1);
    // Idempotent: firing again pushes nothing new.
    expect((await fireDemoPage(db, rt, configDir, nowMs + 20_000)).push.selected).toBe(0);
    // The demo gateway serves the same record through incident.get (IC3), to an owner surface.
    const got = (await dispatchIncidentRpc(
      "incident.get",
      { id: "pagerduty:PDEMO412" },
      { db, engine, dependsOn: () => new Map() },
      { kind: "ui" },
    )) as { kind: "hit"; value: { record: { markdown: string } | null } };
    expect(got.value.record?.markdown).toContain("payment-service");
  });

  test("with the PRODUCTION notifier (delivers: false) the pushed toast records skipped, never delivered", async () => {
    const { db, configDir, dataDir } = fresh();
    const nowMs = Date.now();
    await seedDemoCorpus(db, { configDir, dataDir, nowMs });
    const infoCalls: unknown[] = [];
    const logger = {
      info: (...args: unknown[]) => void infoCalls.push(args),
    } as unknown as Parameters<typeof createUnimplementedNotifications>[0];
    // The exact object platform/assemble.ts builds and hands the runtime whole.
    const notifications = createUnimplementedNotifications(logger);
    expect(notifications.delivers).toBe(false);
    const rt = assembleOncallPushRuntime({
      records: engineForConfigDir(db, configDir, () => nowMs),
      settleImmediately: true,
      db,
      configDir,
      notifications,
      logger: { error: () => {} },
      now: () => nowMs,
    });
    await fireDemoPage(db, rt, configDir, nowMs);
    expect(rt.store.get("pagerduty:PDEMO412")?.delivery["toast"]).toMatchObject({
      outcome: "skipped",
      reason: NO_NOTIFIER_REASON,
    });
    expect(infoCalls).toHaveLength(0); // show() was never even called
    // The demo config names no ChatOps namespace, so the chat sink posts nothing (I41).
    expect(rt.store.get("pagerduty:PDEMO412")?.delivery["chatops"]).toMatchObject({
      outcome: "skipped",
      reason: "no [oncall.push] chatops_namespace",
    });
  });

  test("the story deploy finishes ~8 minutes before the page", async () => {
    const { db, configDir, dataDir } = fresh();
    const nowMs = Date.now();
    await seedDemoCorpus(db, { configDir, dataDir, nowMs });
    // annotateDeployment (deployment/annotate.ts) stores finished_at_ms in item.metadata.
    const row = db
      .query(
        "SELECT json_extract(metadata, '$.finished_at_ms') AS f FROM item WHERE type = 'deployment' AND json_extract(metadata, '$.run_id') = '7412'",
      )
      .get() as { f: number } | null;
    expect(row).not.toBeNull();
    expect(row?.f).toBeGreaterThanOrEqual(nowMs - 9 * MINUTE);
    expect(row?.f).toBeLessThanOrEqual(nowMs - 7 * MINUTE);
  });

  test("the fired page is linked to the demo persona through the graph", async () => {
    const { db, configDir, dataDir } = fresh();
    const nowMs = Date.now();
    await seedDemoCorpus(db, { configDir, dataDir, nowMs });
    const rt = assembleOncallPushRuntime({
      records: engineForConfigDir(db, configDir, () => nowMs),
      settleImmediately: true,
      db,
      configDir,
      notifications: { show: () => {} },
      logger: { error: () => {} },
      now: () => nowMs,
    });
    await fireDemoPage(db, rt, configDir, nowMs);
    const assigned = count(
      db,
      `SELECT COUNT(*) AS n FROM graph_relation r
         JOIN graph_entity pe ON pe.id = r.from_id
         JOIN graph_entity ie ON ie.id = r.to_id
        WHERE r.type = 'assigned' AND pe.type = 'person' AND ie.external_id LIKE '%PDEMO412%'`,
    );
    expect(assigned).toBe(1);
  });

  test("refuses a non-empty index — it never truncates", async () => {
    const { db, configDir, dataDir } = fresh();
    await seedDemoCorpus(db, { configDir, dataDir, nowMs: 5 * DAY * 365 });
    await expect(
      seedDemoCorpus(db, { configDir, dataDir, nowMs: 5 * DAY * 365 }),
    ).rejects.toBeInstanceOf(DemoSeedRefusedError);
  });

  // The paging incident is no longer seeded (`fireDemoPage` writes it at fire time), so the rebase
  // is pinned on the story deploy instead: it must land minutes before THAT seed's now.
  test("windows rebase: a seed seven days later has the story deploy inside the last hour of THAT now", async () => {
    for (const nowMs of [5 * DAY * 365, 5 * DAY * 365 + 7 * DAY]) {
      const { db, configDir, dataDir } = fresh();
      await seedDemoCorpus(db, { configDir, dataDir, nowMs });
      const recent = count(
        db,
        "SELECT COUNT(*) AS n FROM item WHERE type = 'deployment' AND json_extract(metadata, '$.run_id') = '7412' AND json_extract(metadata, '$.finished_at_ms') BETWEEN ? AND ?",
        [nowMs - 60 * MINUTE, nowMs],
      );
      expect(recent).toBe(1);
      expect(
        count(
          db,
          "SELECT COUNT(*) AS n FROM item WHERE service = 'pagerduty' AND type = 'incident' AND modified_at >= ?",
          [nowMs - DAY],
        ),
      ).toBe(0);
    }
  });
});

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

describe("seeded pr rows follow the canonical contract", () => {
  test("every type='pr' row has an integer $.number and the current meta_v", async () => {
    const { db, configDir, dataDir } = fresh();
    await seedDemoCorpus(db, { configDir, dataDir, nowMs: 5 * DAY * 365 });
    const rows = db.query("SELECT metadata FROM item WHERE type = 'pr'").all() as {
      metadata: string;
    }[];
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      const m = JSON.parse(r.metadata) as Record<string, unknown>;
      expect(Number.isInteger(m["number"])).toBe(true);
      expect(m["meta_v"]).toBe(PR_META_VERSION);
    }
  });
});

describe("seedDemoCorpus on-call shifts (MB3)", () => {
  test("seeds one oncall_shift per Acme service, and the payment-service one names Sam", async () => {
    const { db, configDir, dataDir } = fresh();
    const nowMs = 5 * DAY * 365;
    await seedDemoCorpus(db, { configDir, dataDir, nowMs });
    expect(count(db, "SELECT COUNT(*) AS n FROM item WHERE type = 'oncall_shift'")).toBe(3);
    const r = queryOncallNow(db, { nowMs, term: "payment-service" });
    expect(r.status).toBe("ok");
    expect(r.shifts).toHaveLength(1);
    expect(r.shifts[0]).toMatchObject({ userName: "Sam Rivera", isMe: true });
    // The shifts cover the seed time whenever it is seeded, and the data is fresh.
    expect(queryOncallNow(db, { nowMs: nowMs + 5 * 60 * MINUTE }).status).toBe("ok");
    expect(r.sources[0]?.stale).toBe(false);
    for (const t of ["checkout-web", "ledger-worker"]) {
      expect(queryOncallNow(db, { nowMs, term: t }).status).toBe("ok");
    }
  });
});
