import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { ownerGatesOf, read, readDirFiles } from "../../test/helpers/security-invariants.ts";

describe("I57 (a) - assembling an incident record is inert: it reads the local index and writes only its own tables", () => {
  test("9: IC4 - the timeline, the cascade, the link reader and the replay append no egress row and make no fetch", async () => {
    const { createMemoryIndexDb } = await import("../connectors/connector-sync-test-helpers.ts");
    const writers = await import("../incident/__fixtures__/trigger-writers.ts");
    const idx = await import("../incident/__fixtures__/index-writers.ts");
    const { createIncidentEngine } = await import("../incident/incident-engine.ts");
    const { DEFAULT_INCIDENT_CONFIG } = await import("../config/incident-toml.ts");
    const { readTimeline } = await import("../incident/timeline-read.ts");
    const { readCascade } = await import("../incident/cascade-read.ts");
    const { readLinkedActions } = await import("../incident/action-links.ts");
    const { replayIncident, chainVerifiers } = await import("../audit/incident-replay.ts");
    const db = createMemoryIndexDb();
    try {
      const api = idx.serviceConfig({ serviceId: "api", pagerdutyServices: ["PSVC1"] });
      const dbCfg = idx.serviceConfig({ serviceId: "db", pagerdutyServices: ["PSVC2"] });
      const resolver = idx.resolverFor(api, dbCfg);
      const T = idx.T0;
      writers.writePagerdutyIncident(db, { id: "A", openedAtMs: T, priority: "P1" }, resolver);
      writers.writePagerdutyIncident(
        db,
        { id: "B", openedAtMs: T + 60_000, priority: "P1", pagerdutyServiceId: "PSVC2" },
        resolver,
      );
      const engine = createIncidentEngine({
        db,
        now: () => T + 120_000,
        emit: () => {},
        loadServiceConfigs: () => idx.configMap(api, dbCfg),
        readConfig: () => ({ incident: DEFAULT_INCIDENT_CONFIG, pagerdutyP1Aliases: [] }),
        demo: false,
        logger: { warn: () => {} },
      });
      await engine.trigger("pagerduty");
      const id = (db.query("SELECT id FROM incident_record LIMIT 1").get() as { id: string }).id;
      const before = (db.query("SELECT count(*) AS n FROM egress_ledger").get() as { n: number }).n;
      const realFetch = globalThis.fetch;
      let fetches = 0;
      globalThis.fetch = (() => {
        fetches += 1;
        return Promise.reject(new Error("no network from an incident read"));
      }) as unknown as typeof fetch;
      try {
        readTimeline(db, id);
        readCascade(db, new Map([["api", ["db"]]]));
        readLinkedActions(db, id);
        replayIncident(db, id, chainVerifiers({ rawDb: db } as never));
      } finally {
        globalThis.fetch = realFetch;
      }
      expect(fetches).toBe(0);
      expect((db.query("SELECT count(*) AS n FROM egress_ledger").get() as { n: number }).n).toBe(
        before,
      );
    } finally {
      db.close();
    }
  });

  test("10: IC4 - D46(e) holds over the real tree; a linked action is never delegated and never standing-approved, and its link is the first key of the audit row", async () => {
    const { checkIncidentLinkMinting } = await import(
      "../../../../scripts/structure-audit/check-nimbus-invariants.ts"
    );
    const { iterateSourceFiles } = await import("../../../../scripts/structure-audit/lib.ts");
    const files: { relPath: string; contents: string }[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(checkIncidentLinkMinting(files)).toEqual([]);

    const { Database } = await import("bun:sqlite");
    const { runIndexedSchemaMigrations } = await import("../index/migrations/runner.ts");
    const { DelegationStore } = await import("../engine/delegation-store.ts");
    const { NULL_EGRESS_SINK } = await import("../egress/egress-ledger.ts");
    const { ToolExecutor } = await import("../engine/executor.ts");
    const dbd = new Database(":memory:");
    runIndexedSchemaMigrations(dbd, 35);
    const store = new DelegationStore(dbd);
    store.create({
      delegatePeer: "peer:bob",
      scopeKind: "action_type",
      scopeValue: "email.send",
      expiresAt: 9e15,
      nowMs: 1,
    });
    const rows: { hitlStatus: string; actionJson: string }[] = [];
    let delegateAsked = 0;
    let ownerAsked = 0;
    const exec = new ToolExecutor(
      {
        requestApproval: async () => {
          ownerAsked += 1;
          return { approved: true, answerSource: "human" as const };
        },
      },
      { recordAudit: (e) => rows.push({ hitlStatus: e.hitlStatus, actionJson: e.actionJson }) },
      { dispatch: async () => ({}) },
      {
        store,
        isOperatorValid: () => true,
        requestRemote: async () => {
          delegateAsked += 1;
          return { kind: "answered" as const, peerId: "peer:bob", approved: true };
        },
      },
      NULL_EGRESS_SINK,
    );
    const link = { id: "inc_0123456789abcdef", version: 1 };
    await exec.execute({ type: "email.send", payload: {}, incident: link });
    expect(delegateAsked).toBe(0);
    expect(ownerAsked).toBe(1);
    expect(rows[0]?.hitlStatus).toBe("approved");
    expect(
      rows[0]?.actionJson.startsWith('{"incident":{"id":"inc_0123456789abcdef","version":1}'),
    ).toBe(true);
    expect(rows[0]?.actionJson).not.toContain("standingRule");
    // an outside origin on a linked action is refused before any row
    const before = rows.length;
    await expect(
      exec.execute({ type: "email.send", payload: {}, incident: link, origin: "model" }),
    ).rejects.toThrow();
    expect(rows).toHaveLength(before);
    dbd.close();
  });

  test("8: erasure reaches everything a record's text reached, in the erasers' own transaction, and nothing else erases the tables", async () => {
    const { createMemoryIndexDb } = await import("../connectors/connector-sync-test-helpers.ts");
    const { seedErasureScenario, recordItems, briefItems } = await import(
      "../incident/__fixtures__/erasure-seed.ts"
    );
    const { LocalIndex } = await import("../index/local-index.ts");
    const { runDataDelete } = await import("../commands/data-delete.ts");
    const { memVault, newIndex } = await import("../../test/fixtures/data-test-helpers.ts");

    // LocalIndex.removeConnectorIndexData("slack"): the two Slack-citing records and the brief of each go.
    const db = createMemoryIndexDb();
    try {
      seedErasureScenario(db);
      new LocalIndex(db).removeConnectorIndexData("slack");
      expect(recordItems(db)).toEqual(["sentry:S1"]);
      expect(briefItems(db)).toEqual(["bigeye:OLD-NO-RECORD", "sentry:S1"]);
    } finally {
      db.close();
    }
    const db2 = createMemoryIndexDb();
    try {
      seedErasureScenario(db2);
      db2.run(
        "CREATE TRIGGER boom BEFORE DELETE ON pushed_brief BEGIN SELECT RAISE(ABORT, 'forced'); END",
      );
      expect(() => new LocalIndex(db2).removeConnectorIndexData("slack")).toThrow("forced");
      expect(recordItems(db2)).toHaveLength(3);
    } finally {
      db2.close();
    }
    // runDataDelete does the same through the same function
    const idx = newIndex();
    seedErasureScenario(idx.rawDb);
    await runDataDelete({ service: "slack", dryRun: false, vault: memVault(), index: idx });
    expect(recordItems(idx.rawDb)).toEqual(["sentry:S1"]);

    // source pins: both erasers go through the one list, which calls it; nothing else deletes the tables
    const localIndex = await read("packages/gateway/src/index/local-index.ts");
    const dataDelete = await read("packages/gateway/src/commands/data-delete.ts");
    const list = await read("packages/gateway/src/index/service-erasure.ts");
    expect(stripComments(localIndex)).toContain("eraseServiceRows(this.db, serviceId)");
    expect(stripComments(dataDelete)).toContain("eraseServiceRows(input.index.rawDb");
    expect(stripComments(list)).toContain("eraseIncidentDataForService(db, service)");
    const writers = (await readDirFiles("packages/gateway/src")).filter((f) =>
      /\b(?:DELETE\s+FROM|DROP\s+TABLE(?:\s+IF\s+EXISTS)?)\s+["'`[]?incident_record(?:_version)?\b/i.test(
        stripComments(f.contents),
      ),
    );
    expect(writers.map((f) => f.rel)).toEqual(["incident/incident-store.ts"]);
  });

  test("11: IC7a - the post-mortem draft keeps incident/ inert; the push is the owner's own linked action and reaches no model", async () => {
    const all = await readDirFiles("packages/gateway/src");
    const code = (rel: string): string => {
      const f = all.find((x) => x.rel === rel);
      if (f === undefined) throw new Error(`missing ${rel}`);
      return stripComments(f.contents);
    };
    // The draft's reads live in incident/ and the pure renderer in agents/_lib/incident*: neither names a
    // runner, a synthesis call, the executor, the push or the row ids (static D46(a)).
    for (const rel of [
      "incident/postmortem-brief.ts",
      "agents/_lib/incident-postmortem-render.ts",
    ]) {
      const c = code(rel);
      expect(c, rel).not.toMatch(
        /SynthesisRunner|\bsynthesize\(|buildOwnerPushExecutor|pushPostmortem|PAGE_PUSH_TOOL_IDS|\.execute\(/,
      );
    }
    // Only the draft module meets a runner; it never meets an executor or a link.
    const draft = code("postmortem/postmortem-draft.ts");
    expect(draft).toContain("synthesize(brief, { runner: deps.runner })");
    expect(draft).not.toMatch(/mintIncidentLink|buildOwnerPushExecutor|\.execute\(/);
    // The push never builds an executor, dispatches or answers a prompt: it only calls the one it is given.
    const push = code("postmortem/postmortem-push.ts");
    expect(push).not.toMatch(
      /buildOwnerPushExecutor|new ToolExecutor|\bdispatch\s*\(|requestApproval|requestConsent|SynthesisRunner|synthesize\(/,
    );
    expect(push.match(/\bmintIncidentLink\(/g)).toHaveLength(1);
    // Each action the push builds carries the link and no outside-party field.
    const build = push.slice(
      push.indexOf("function buildAction"),
      push.indexOf("async function run("),
    );
    expect(build).toContain("incident: link");
    expect(build).not.toMatch(/origin|proposer|provenance/);
    // The page rows are named in one place and imported by the push alone: no tool, door or workflow path.
    const importers = all
      .filter((f) => /\bPAGE_PUSH_TOOL_IDS\b/.test(stripComments(f.contents)))
      .map((f) => f.rel)
      .sort();
    expect(importers).toEqual([
      "connectors/connector-writes/page-push-rows.ts",
      "postmortem/postmortem-push.ts",
    ]);
    // The owner's push executor has no delegation and EMPTY extras: no before-state runner, no standing rule.
    const runAsk = code("engine/run-ask.ts");
    const builder = runAsk.slice(
      runAsk.indexOf("export function buildOwnerPushExecutor"),
      runAsk.indexOf("function newDoorExecutor"),
    );
    expect(builder).toMatch(/undefined,\s*\{\},\s*p\.audit/);
    expect(builder).not.toMatch(/standingRules|beforeState|unattended|delegation/);
    // No post-mortem model tool; the kind is checked first: the draft a read, the push and synthesis writes (I63).
    expect(code("engine/connector-write-agent-tools.ts")).not.toMatch(/postmortem/i);
    const rpc = code("ipc/postmortem-rpc.ts");
    const pm = ["postmortem", "postmortemPush"];
    expect(ownerGatesOf(rpc, "incident.", pm).join()).toBe("read,write");
    const refuseAt = rpc.indexOf("if (wantModel && !isOwnerWriteKind(caller.kind)) {");
    expect(refuseAt > 0 && refuseAt < rpc.indexOf("recordIdFor(ctx.db, m, p,")).toBe(true);
    // The model is reached only when the request says so.
    expect(rpc).toContain("const runner = wantModel ? ctx.runner() : undefined;");
  });
});

describe("I57 (a) IC9b - the incident update draft and the scribe are inert; the send is the owner's own linked action (Phase 10 IC9b)", () => {
  test("1: static D46(e) holds over the real tree with the send anchored, and the send names the minter", async () => {
    const { checkIncidentLinkMinting, RULE_ANCHORS } = await import(
      "../../../../scripts/structure-audit/check-nimbus-invariants.ts"
    );
    const { iterateSourceFiles } = await import("../../../../scripts/structure-audit/lib.ts");
    const files: { relPath: string; contents: string }[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(checkIncidentLinkMinting(files)).toEqual([]);
    expect(RULE_ANCHORS).toContain("packages/gateway/src/incident-update/update-send.ts");
    const send = await read("packages/gateway/src/incident-update/update-send.ts");
    expect(send).toContain("mintIncidentLink(deps.db, recordId)");
  });

  test("2: the scribe is built only off a demo gateway and is told AFTER the incident.assembled event", async () => {
    const src = await read("packages/gateway/src/platform/assemble/scheduler-mesh.ts");
    expect(src).toMatch(
      /const incidentScribe = paths\.demo\s*\?\s*undefined\s*:\s*createIncidentScribe\(/,
    );
    const evt = src.indexOf('emitGatewayEvent("incident.assembled", { ...p });');
    const told = src.indexOf("incidentScribe?.onAssembled(p);");
    expect(evt).toBeGreaterThan(0);
    expect(told).toBeGreaterThan(evt);
    // the scribe's construction names nothing that can post, dispatch or ask a model
    const from = src.indexOf("createIncidentScribe({");
    const body = src.slice(from, src.indexOf("});", from));
    expect(body).not.toMatch(/\b(?:egress|executor|connectors|dispatcher|vault|llm|chatops)\b/i);
  });

  test("3: a queued draft holds no indexed text on disk", async () => {
    const { createIncidentScribe } = await import("../incident-update/scribe.ts");
    const { mkdtempSync, readdirSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "nimbus-i57-ic9b-"));
    try {
      const scribe = createIncidentScribe({
        dataDir: dir,
        enabled: () => true,
        now: () => 1,
        emit: () => {},
        notify: async () => {},
        logger: { warn: () => {} },
      });
      scribe.onAssembled({ recordId: "inc_0123456789abcdef", version: 4 });
      const qdir = join(dir, "incident-drafts");
      const [name] = readdirSync(qdir);
      expect(name).toBe("inc_0123456789abcdef.v4.json");
      expect(JSON.parse(readFileSync(join(qdir, name as string), "utf8"))).toEqual({
        recordId: "inc_0123456789abcdef",
        version: 4,
        queuedAtMs: 1,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("4: a send whose ChatOps bindings cannot be read is refused before the executor is reached", async () => {
    const { sendIncidentUpdate } = await import("../incident-update/update-send.ts");
    const { createMemoryIndexDb } = await import("../connectors/connector-sync-test-helpers.ts");
    const { buildRecord } = await import("../incident/__fixtures__/record-builder.ts");
    const { upsertIncidentRecord } = await import("../incident/incident-store.ts");
    const db = createMemoryIndexDb();
    try {
      const stored = upsertIncidentRecord(db, {
        record: buildRecord({ itemId: "pagerduty:PDI57" }),
        markdown: "# x",
        recordSha256: "d".repeat(64),
        citedServices: ["pagerduty"],
        nowMs: 1,
      });
      let executed = 0;
      const out = await sendIncidentUpdate(
        {
          db,
          executor: {
            execute: async () => {
              executed += 1;
              return { status: "ok", result: null };
            },
          },
          chatops: () => undefined,
        },
        stored.recordId,
        { platform: "slack", channel: "C0STATUS" },
        "Incident update",
      );
      expect(out.outcome).toBe("refused");
      expect(executed).toBe(0);
    } finally {
      db.close();
    }
  });

  test("5: the three methods answer owner kinds only and none is renderer-callable", async () => {
    const rpc = await read("packages/gateway/src/ipc/incident-update-rpc.ts");
    const ic9b = ["update", "updateSend", "updateQueue"];
    expect(ownerGatesOf(rpc, "incident.", ic9b).join()).toBe("read,write,read");
    const bridge = await read("packages/ui/src-tauri/src/gateway_bridge.rs");
    const allow = bridge.slice(0, bridge.indexOf("#[cfg(test)]"));
    expect(allow).not.toMatch(/"incident\.update/);
  });
});
