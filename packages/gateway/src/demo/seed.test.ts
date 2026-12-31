import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { runDecisions } from "../agents/decisions.ts";
import { loadNimbusFilesystemRootsFromConfigDir } from "../config/filesystem-toml.ts";
import { loadNimbusDecisionsFromConfigDir } from "../config/nimbus-toml/briefs-glossary-decisions.ts";
import { loadNimbusServiceConfigsFromConfigDir } from "../config/nimbus-toml.ts";
import { PR_META_VERSION } from "../connectors/pr-meta.ts";
import { engineForConfigDir } from "../incident/__fixtures__/test-engine.ts";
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
import { DAY, MINUTE } from "./corpus/types.ts";
import { DEMO_SEED_MARKER, DemoSeedRefusedError, fireDemoPage, seedDemoCorpus } from "./seed.ts";
import { count, setupSeedTests } from "./testing/seed.test-helpers.ts";

const { fresh, stopFirst } = setupSeedTests();

// Every runtime a test assembles is stopped, so its live `enabled` reader never outlives it.
function assembleOncallPushRuntime(deps: OncallPushBootDeps): OncallPushRuntime {
  const rt = assembleRuntime(deps);
  stopFirst(() => rt.stop());
  return rt;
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
      "The last deployment of its service before the alert, 11 min before it",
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
