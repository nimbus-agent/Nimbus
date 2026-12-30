import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read, readDirFiles } from "../../test/helpers/security-invariants.ts";

describe("I57 (a) - assembling an incident record is inert: it reads the local index and writes only its own tables", () => {
  const INCIDENT_FILES = async (): Promise<{ rel: string; contents: string }[]> => [
    ...(await readDirFiles("packages/gateway/src/incident")),
    ...(await readDirFiles("packages/gateway/src/agents/_lib")).filter((f) =>
      /(?:^|\/)incident[\w.-]*\.ts$/.test(f.rel),
    ),
  ];

  test("1: static D46(a) holds over the real tree, both halves of its scope are visited and anchored", async () => {
    const { checkIncidentConfinement, RULE_ANCHORS } = await import(
      "../../../../scripts/structure-audit/check-nimbus-invariants.ts"
    );
    const { iterateSourceFiles } = await import("../../../../scripts/structure-audit/lib.ts");
    const files: { relPath: string; contents: string }[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(checkIncidentConfinement(files)).toEqual([]);
    expect(files.some((f) => f.relPath === "packages/gateway/src/incident/assemble.ts")).toBe(true);
    expect(
      files.some((f) => f.relPath === "packages/gateway/src/agents/_lib/incident-render.ts"),
    ).toBe(true);
    expect(RULE_ANCHORS).toContain("packages/gateway/src/incident/assemble.ts");
    expect(RULE_ANCHORS).toContain("packages/gateway/src/agents/_lib/incident-render.ts");
  });

  test("2: a full trigger pass over a seeded index appends no egress row, makes no fetch, and the engine's deps carry no dispatcher, executor, vault or runner", async () => {
    const { createMemoryIndexDb } = await import("../connectors/connector-sync-test-helpers.ts");
    const writers = await import("../incident/__fixtures__/trigger-writers.ts");
    const idx = await import("../incident/__fixtures__/index-writers.ts");
    const { createIncidentEngine } = await import("../incident/incident-engine.ts");
    const { DEFAULT_INCIDENT_CONFIG } = await import("../config/incident-toml.ts");
    type EngineDeps = import("../incident/incident-engine.ts").IncidentEngineDeps;
    // type level: none of these keys exists on the deps type
    type Forbidden =
      | "dispatcher"
      | "executor"
      | "connectors"
      | "vault"
      | "llm"
      | "runner"
      | "egress"
      | "mesh"
      | "fetch";
    const noForbiddenKey: Extract<keyof EngineDeps, Forbidden> extends never ? true : false = true;
    expect(noForbiddenKey).toBe(true);

    const db = createMemoryIndexDb();
    try {
      const cfg = idx.serviceConfig({ serviceId: "payments", pagerdutyServices: ["PSVC1"] });
      // CloudWatch's alarm opens a record only when it is linked, so it has a service of its own.
      const aws = idx.serviceConfig({
        serviceId: "aws",
        pagerdutyServices: [],
        jsmAlertTags: [],
        cloudwatchAlarms: ["aws-*"],
      });
      const resolver = idx.resolverFor(cfg, aws);
      const T = idx.T0;
      idx.markSynced(db, "slack", T);
      idx.writeDeployment(db, resolver, { service: "payments", startedAtMs: T - 600_000 });
      idx.writeSlackMessage(db, { ts: "1.000001", text: "payments looks slow", atMs: T });
      writers.writePagerdutyIncident(db, { id: "P", openedAtMs: T, priority: "P1" }, resolver);
      writers.writeJsmAlert(
        db,
        { id: "J", openedAtMs: T, priority: "P1", tags: ["payments"] },
        resolver,
      );
      writers.writeSentryIssue(db, { id: "S", level: "fatal", firstSeenMs: T }, resolver);
      writers.writeMonteCarloIncident(db, { id: "M", severity: "SEV-1", firstSeenMs: T }, resolver);
      writers.writeBigeyeIssue(db, { id: "B", slaStatus: "breached", syncedAtMs: T }, resolver);
      // Of no configured service, so it opens a record of its own beside the pages.
      writers.writePrometheusAlert(db, { id: "A", openedAtMs: T, alertService: "x" }, resolver);
      writers.writePrometheusAlert(
        db,
        { tool: "grafana", id: "G", openedAtMs: T, alertService: "y" },
        resolver,
      );
      writers.writePrometheusAlert(
        db,
        { tool: "datadog", id: "D", openedAtMs: T, alertService: "z" },
        resolver,
      );
      writers.writePrometheusAlert(
        db,
        { tool: "cloudwatch", id: "C", openedAtMs: T, name: "aws-5xx" },
        resolver,
      );
      db.run("UPDATE _meta SET value = '0' WHERE key = 'incident_alert_decisions_since_ms'");
      const deps: EngineDeps = {
        db,
        now: () => T + 60_000,
        emit: () => {},
        loadServiceConfigs: () => idx.configMap(cfg, aws),
        readConfig: () => ({
          incident: { ...DEFAULT_INCIDENT_CONFIG, bigeyeSlaStatuses: ["breached"] },
          pagerdutyP1Aliases: [],
        }),
        demo: false,
        logger: { warn: () => {} },
      };
      expect(Object.keys(deps).sort()).toEqual(
        ["db", "demo", "emit", "loadServiceConfigs", "logger", "now", "readConfig"].sort(),
      );
      const before = (db.query("SELECT count(*) AS n FROM egress_ledger").get() as { n: number }).n;
      const realFetch = globalThis.fetch;
      let fetches = 0;
      globalThis.fetch = (() => {
        fetches += 1;
        return Promise.reject(new Error("no network from the incident engine"));
      }) as unknown as typeof fetch;
      try {
        const engine = createIncidentEngine(deps);
        for (const svc of [
          "pagerduty",
          "jira",
          "sentry",
          "montecarlo",
          "bigeye",
          "prometheus",
          "grafana",
          "datadog",
          "cloudwatch",
        ]) {
          await engine.trigger(svc);
        }
      } finally {
        globalThis.fetch = realFetch;
      }
      expect(fetches).toBe(0);
      expect((db.query("SELECT count(*) AS n FROM egress_ledger").get() as { n: number }).n).toBe(
        before,
      );
      expect((db.query("SELECT count(*) AS n FROM incident_record").get() as { n: number }).n).toBe(
        9,
      );
    } finally {
      db.close();
    }
  });

  test("3: OR-10-8 - no model anywhere in the incident files: no synthesis runner, and every synthesize() call has one argument", async () => {
    const files = await INCIDENT_FILES();
    expect(files.some((f) => f.rel === "assemble.ts")).toBe(true);
    expect(files.some((f) => f.rel.includes("incident-render"))).toBe(true);
    expect(files.some((f) => f.rel.startsWith("lanes/"))).toBe(true);
    for (const f of files) {
      expect(stripComments(f.contents), f.rel).not.toMatch(
        /\bSynthesisRunner\b|\bresolveForSynthesis\b|\bcreateLlm\w*\b|synthesis-llm|\brunner\s*:/,
      );
    }
    // every call in EVERY incident file, not only assemble.ts: a lane could pass options (a runner) too
    const synthesizeArgs = (src: string): string[] =>
      [...stripComments(src).matchAll(/\bsynthesize\s*\(([^)]*)\)/g)].map((m) =>
        (m[1] ?? "").trim(),
      );
    const all = files.flatMap((f) =>
      synthesizeArgs(f.contents).map((arg) => ({ rel: f.rel, arg })),
    );
    expect(all.some((c) => c.rel === "assemble.ts")).toBe(true);
    for (const c of all) expect(c.arg, c.rel).toMatch(/^[\w.]+$/);
    // the scan itself catches a two-argument call anywhere (negative fixtures)
    expect(synthesizeArgs("await synthesize(brief, options);")).toEqual(["brief, options"]);
    expect(synthesizeArgs("await synthesize(brief, { runner });")).toEqual(["brief, { runner }"]);
  });

  test("4: the hook triggers the engine before the push, and the engine's construction names no egress, executor, connectors, vault or llm", async () => {
    const src = await read("packages/gateway/src/platform/assemble/scheduler-mesh.ts");
    const at = src.indexOf("incidentEngine.trigger(serviceId)");
    const push = src.indexOf("oncallPush.trigger(serviceId)");
    expect(at).toBeGreaterThan(0);
    expect(push).toBeGreaterThan(at);
    const from = src.indexOf("createIncidentEngine({");
    expect(from).toBeGreaterThan(0);
    const body = src.slice(from, src.indexOf("\n  });", from));
    expect(body.length).toBeGreaterThan(100);
    expect(body).not.toMatch(/\b(?:egress|executor|connectors|vault|llm)\b/i);
    // Settings read as empty would decide for good that no alert belongs to a service: a failed read must throw.
    expect(body).toContain("loadNimbusServiceConfigsFromConfigDir(");
    expect(body).not.toMatch(/loadServiceConfigsOr/);
  });

  test("4b: a retried non-PagerDuty push passes the same proof as the first push, by ONE shared predicate", async () => {
    const sel = await read("packages/gateway/src/oncall-push/push-record-selector.ts");
    const runner = await read("packages/gateway/src/oncall-push/push-runner.ts");
    // both entry points call the one predicate, and neither re-implements the on-call check
    expect(sel.match(/proofSkip\(db, /g)?.length).toBe(2);
    expect(sel.match(/ownerOnCallForService\(/g)?.length).toBe(1);
    // the retry path reaches delivery for a non-PagerDuty record only through the proof
    const retry = runner.slice(runner.indexOf("async function doRetry"));
    const proofAt = retry.indexOf("proveRecordForRetry(");
    const deliverAt = retry.indexOf("deps.deliver([{ row, incident: proof.incident }])");
    expect(proofAt).toBeGreaterThan(0);
    expect(deliverAt).toBeGreaterThan(proofAt);
    expect(runner.match(/pushIncidentForItem\(/g)?.length).toBe(1); // the PagerDuty-only call
    expect(runner).not.toMatch(/ownerOnCallForService/);
  });

  test("5: D46(d) - the record tables are written only by their store, over the real tree", async () => {
    const { checkIncidentRecordConfinement } = await import(
      "../../../../scripts/structure-audit/check-nimbus-invariants.ts"
    );
    const { iterateSourceFiles } = await import("../../../../scripts/structure-audit/lib.ts");
    const files: { relPath: string; contents: string }[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(checkIncidentRecordConfinement(files)).toEqual([]);
    expect(files.some((f) => f.relPath === "packages/gateway/src/incident/incident-store.ts")).toBe(
      true,
    );
  });

  test("6: I31 - the incident kind is in the reserved registry and a hostile runner cannot remove its Gaps or Data freshness", async () => {
    const { RESERVED_HEADINGS_BY_KIND } = await import("../agents/_lib/reserved-sections.ts");
    const { synthesize } = await import("../agents/_lib/synthesize.ts");
    const { buildRecord } = await import("../incident/__fixtures__/record-builder.ts");
    expect(RESERVED_HEADINGS_BY_KIND.incident).toEqual(["## Gaps", "## Data freshness"]);
    const record = {
      ...buildRecord(),
      freshness: {
        rows: [{ service: "pagerduty", connected: true, lastSyncMs: 1_000_000 }],
        chatToMs: null,
        onCallStale: null,
      },
    };
    const out = await synthesize(
      {
        kind: "incident",
        agentVersion: 1,
        generatedAt: 0,
        latencyMs: 0,
        gaps: [{ category: "empty_index", detail: "I57-GAP-SENTINEL" }],
        record,
      },
      {
        runner: {
          run: async () => ({
            ok: true as const,
            markdown: "# Incident\n\nAll good.",
            model: "m",
            remote: false,
          }),
        },
      },
    );
    expect(out.markdown).toContain("I57-GAP-SENTINEL");
    expect(out.markdown).toContain("## Data freshness");
  });

  test("7: provider text is stored without control characters and rendered through the hardening helpers", async () => {
    const { createMemoryIndexDb } = await import("../connectors/connector-sync-test-helpers.ts");
    const writers = await import("../incident/__fixtures__/trigger-writers.ts");
    const idx = await import("../incident/__fixtures__/index-writers.ts");
    const { assembleOne } = await import("../incident/assemble.ts");
    const db = createMemoryIndexDb();
    try {
      const cfg = idx.serviceConfig();
      const evil = `x](javascript:alert(1)) ${String.fromCodePoint(0x1b)}[31m${String.fromCodePoint(0x202e)}\n## Gaps\n- forged`;
      const id = writers.writePagerdutyIncident(
        db,
        { id: "EVIL", title: evil, openedAtMs: idx.T0, priority: "P1" },
        idx.resolverFor(cfg),
      );
      const out = await assembleOne(
        { db, loadServiceConfigs: () => idx.configMap(cfg) },
        id,
        idx.T0 + 1000,
      );
      if (out.outcome === "missing") throw new Error("fixture");
      const row = db
        .query("SELECT title, markdown, record_json FROM incident_record WHERE id = ?")
        .get(out.recordId) as { title: string; markdown: string; record_json: string };
      for (const text of [row.title, row.record_json]) {
        expect(text).not.toContain(String.fromCodePoint(0x1b));
        expect(text).not.toContain(String.fromCodePoint(0x202e));
      }
      expect(row.title).not.toContain("\n");
      // the one `## Gaps` line is the reserved block built from the record's own gaps, not the title's
      expect(row.markdown.split("\n").filter((l) => l === "## Gaps")).toHaveLength(1);
      expect(row.markdown).not.toMatch(/(?<!\\)\]\(javascript:/);
    } finally {
      db.close();
    }
  });
});

describe("I57 (a) - IC8: the radar and the anomaly baseline are inert (detection never acts)", () => {
  test("12: D46(f) holds over the real tree with its anchor; a predict pass appends no egress or audit row, makes no fetch, and its toast carries counts only", async () => {
    const { checkIncidentFindingConfinement, RULE_ANCHORS } = await import(
      "../../../../scripts/structure-audit/check-nimbus-invariants.ts"
    );
    const { iterateSourceFiles } = await import("../../../../scripts/structure-audit/lib.ts");
    const files: { relPath: string; contents: string }[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(checkIncidentFindingConfinement(files)).toEqual([]);
    expect(RULE_ANCHORS).toContain("packages/gateway/src/incident/finding-store.ts");
    expect(files.some((f) => f.relPath === "packages/gateway/src/incident/predict-pass.ts")).toBe(
      true,
    );

    const { createMemoryIndexDb } = await import("../connectors/connector-sync-test-helpers.ts");
    const writers = await import("../incident/__fixtures__/trigger-writers.ts");
    const idx = await import("../incident/__fixtures__/index-writers.ts");
    const { runPredictPass, SETTLE_MS } = await import("../incident/predict-pass.ts");
    const { bucketStart } = await import("../incident/anomaly-baseline.ts");
    const db = createMemoryIndexDb();
    try {
      const api = idx.serviceConfig();
      const resolver = idx.resolverFor(api);
      const now = Date.parse("2026-11-17T12:20:00.000Z");
      const scored = bucketStart(now - SETTLE_MS) - 3_600_000;
      for (let i = 0; i < 6; i++) {
        writers.writeSentryIssue(
          db,
          { id: `x${String(i)}`, firstSeenMs: scored + i, title: "\u001b[31mSECRET title" },
          resolver,
        );
      }
      const toasts: string[] = [];
      const realFetch = globalThis.fetch;
      let fetches = 0;
      globalThis.fetch = (() => {
        fetches += 1;
        return Promise.reject(new Error("no network from a predict pass"));
      }) as unknown as typeof fetch;
      let r: ReturnType<typeof runPredictPass>;
      try {
        r = runPredictPass({
          db,
          config: () => ({
            anomalyZ: 3,
            expectations: [
              {
                key: "sync:github",
                kind: "sync",
                service: "github",
                type: null,
                maxGapMs: 3_600_000,
              },
            ],
          }),
          serviceConfigs: () => idx.configMap(api),
          nowMs: () => now,
          notify: (t, b) => toasts.push(`${t} ${b}`),
          isOwnerOnCallFor: () => true,
        });
      } finally {
        globalThis.fetch = realFetch;
      }
      expect(r.radar.opened).toBe(1);
      expect(r.anomaly.opened).toBe(1);
      expect(fetches).toBe(0);
      expect((db.query("SELECT count(*) AS n FROM egress_ledger").get() as { n: number }).n).toBe(
        0,
      );
      expect((db.query("SELECT count(*) AS n FROM audit_log").get() as { n: number }).n).toBe(0);
      expect(toasts).toHaveLength(2);
      for (const t of toasts) {
        for (const leak of ["SECRET", "github", "payment-service", "sentry"])
          expect(t).not.toContain(leak);
      }
    } finally {
      db.close();
    }
  });
});
