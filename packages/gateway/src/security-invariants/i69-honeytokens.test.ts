/**
 * I69 - a planted decoy the matcher can read never leaves through a Nimbus door, and each sighting is reported.
 * One test per site; every one also proves that a look-alike that was never planted passes.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Writable } from "node:stream";

import { checkHoneytokenSites } from "../../../../scripts/structure-audit/invariants/honeytoken-sites.ts";
import { iterateSourceFiles } from "../../../../scripts/structure-audit/lib.ts";
import {
  deps as cuDeps,
  type Spy,
  terminalLaneStub,
} from "../computer-use/cu-gate.test-helpers.ts";
import { closeSession, openSession, runAction } from "../computer-use/cu-gate.ts";
import {
  DEFAULT_NIMBUS_CODE_EXECUTION_TOML,
  DEFAULT_NIMBUS_COMPUTER_USE_TOML,
} from "../config/nimbus-toml.ts";
import { escapeIdentifier } from "../db/write.ts";
import { makeEgressSink } from "../egress/egress-ledger.ts";
import { buildEgressEntry } from "../egress/egress-record.ts";
import { wrapLedgeredEmbedder } from "../egress/embedding-egress.ts";
import { wrapLedgeredMastraModel } from "../egress/mastra-model-egress.ts";
import { wrapLedgeredProvider } from "../egress/model-egress.ts";
import { withoutPayload } from "../engine/executor/honeytoken-refusal.ts";
import { ToolExecutor } from "../engine/executor.ts";
import { runExecution } from "../exec/exec-gate.ts";
import { extensionProcessEnv } from "../extensions/spawn-env.ts";
import { newDecoy } from "../honeytoken/decoy.ts";
import { CONTENT_REFUSED, HoneytokenBlockedError } from "../honeytoken/report.ts";
import {
  type PlantedForTest,
  plantForTest,
  unplantForTest,
} from "../honeytoken/testing/planted.test-helpers.ts";
import { upsertIndexedItem, upsertIndexedItemForSync } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import type { LlmProvider } from "../llm/types.ts";
import { newCaptureId } from "../mcp-sink/capture-id.ts";
import { createGatewayPinoLoggerForStream } from "../platform/gateway-log-file.ts";
import { ToolgenBroker } from "../toolgen/toolgen-broker.ts";

let db: Database;
let decoy: PlantedForTest;
const lookAlike = (): string => newDecoy("github")[0]?.value ?? "";

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  decoy = plantForTest();
});
afterEach(() => {
  unplantForTest();
  db.close();
});

/** Every text cell of every table: no row of any kind may hold a decoy's value. */
function databaseText(): string {
  const tables = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all();
  return tables
    .map(({ name }) => {
      try {
        return JSON.stringify(db.query(`SELECT * FROM ${escapeIdentifier(name)}`).all());
      } catch {
        return ""; // a virtual table's shadow
      }
    })
    .join("\n");
}

const egress = (): { destination: string; result_status: string }[] =>
  db
    .query<{ destination: string; result_status: string }, []>(
      "SELECT destination, result_status FROM egress_ledger ORDER BY id",
    )
    .all();

describe("I69 - every site looks for a planted decoy", () => {
  test("static D55 holds over the real tree", async () => {
    const files: { relPath: string; contents: string }[] = [];
    for await (const f of iterateSourceFiles()) files.push(f);
    expect(checkHoneytokenSites(files)).toEqual([]);
  }, 30_000);
});

describe("the executor", () => {
  const run = async (body: string) => {
    let asked = 0;
    let dispatched = 0;
    const executor = new ToolExecutor(
      {
        requestApproval: async () => {
          asked += 1;
          return { approved: true, answerSource: "human" as const };
        },
      },
      new LocalIndex(db),
      {
        dispatch: async () => {
          dispatched += 1;
          return {};
        },
      },
      undefined,
      makeEgressSink(db),
    );
    const result = await executor.execute({ type: "file.create", payload: { path: "x", body } });
    return { result, asked, dispatched };
  };

  test("refuses the action unasked, and neither row keeps the payload", async () => {
    const out = await run(`note: ${decoy.github}`);
    expect(out).toMatchObject({ result: { status: "rejected" }, asked: 0, dispatched: 0 });
    expect(egress()).toMatchObject([{ result_status: "blocked" }]);
    expect(databaseText()).not.toContain(decoy.github);
    expect(databaseText()).toContain("honeytoken");
    expect(decoy.sightings()).toMatchObject([
      { honeytokenId: "gh", place: "action", detail: "file.create" },
    ]);
  });

  test("the rows keep what they are joined by, and no decoy in the agent's label", async () => {
    const engineProposal = { proposalId: "p1", reversibility: "reversible" as const };
    const runbookStep = { runbook: decoy.github, step: 1, kind: "read" as const };
    expect(
      withoutPayload({ type: "x.y", payload: { a: decoy.github }, engineProposal, runbookStep }),
    ).toEqual({
      type: "x.y",
      payload: { redacted: "honeytoken" },
      engineProposal,
      runbookStep: { ...runbookStep, runbook: "[REDACTED]" },
    });
    const entry = buildEgressEntry({
      action: { type: "file.create", payload: {} },
      agent: { captureId: newCaptureId(), label: decoy.awsSecret },
      hitlStatus: "rejected",
      resultStatus: "blocked",
      sessionId: undefined,
      now: 1,
    });
    expect(JSON.stringify(entry)).not.toContain(decoy.awsSecret);
    expect(entry.payloadSummary).toContain("[REDACTED]");
  });

  test("a look-alike is asked about as usual", async () => {
    expect(await run(lookAlike())).toMatchObject({ asked: 1, dispatched: 1 });
    expect(decoy.sightings()).toEqual([]);
  });

  test("the two reads that run without the gate refuse too", async () => {
    const make = (extra: object) =>
      new ToolExecutor(
        { requestApproval: async () => ({ approved: true, answerSource: "human" as const }) },
        new LocalIndex(db),
        { dispatch: async () => Promise.reject(new Error("must not read")) },
        undefined,
        makeEgressSink(db),
        undefined,
        undefined,
        extra,
      );
    const before = await make({ dryRun: true }).readBeforeOnly({
      type: "jira.issue.update",
      payload: { input: { text: decoy.github } },
    });
    expect(before).toMatchObject({ status: "refused", reason: CONTENT_REFUSED });
    const drift = await make({ driftCheck: true }).checkTerraformDrift(`/work/${decoy.github}`);
    expect(drift).toMatchObject({ ok: false, reason: CONTENT_REFUSED });
  });
});

describe("running code", () => {
  const run = async (req: { code?: string; filePath?: string }, file = "") => {
    let asked = 0;
    const out = await runExecution(
      { ...req, fsRead: [], fsWrite: [], cwd: process.cwd() },
      {
        runner: {
          platform: "linux",
          spawn: () => {
            throw new Error("must not spawn");
          },
          isFullyActive: () => true,
          degradedReason: () => null,
          canConfine: () => null,
        },
        config: { ...DEFAULT_NIMBUS_CODE_EXECUTION_TOML, enabled: true, allowedRuntimes: ["bun"] },
        enforced: { capabilitiesDisabled: new Set<string>() },
        requestApproval: async () => {
          asked += 1;
          return false;
        },
        db,
        readFile: () => file,
        now: () => 1,
        newId: () => "e1",
      },
    );
    return { out, asked };
  };

  test("a decoy in the code, or in the script file, is refused before consent", async () => {
    const refused = { out: { status: "refused", code: "ERR_CONTENT_REFUSED" }, asked: 0 };
    expect(await run({ code: `print("${decoy.awsSecret}")` })).toMatchObject(refused);
    expect(await run({ filePath: "/w/a.ts" }, `const k = "${decoy.awsSecret}";`)).toMatchObject(
      refused,
    );
    expect(databaseText()).not.toContain(decoy.awsSecret);
    expect((await run({ code: lookAlike() })).asked).toBe(1);
  });
});

describe("computer use", () => {
  test("a decoy put together over two writes is refused when the line is complete", async () => {
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const lane = terminalLaneStub(spy);
    const { deps, db: cuDb } = cuDeps(
      {
        db,
        config: { ...DEFAULT_NIMBUS_COMPUTER_USE_TOML, enabled: true, allowedLanes: ["terminal"] },
        lanes: { terminal: { ...cuDeps().deps.lanes.terminal, openLane: async () => lane } },
      },
      spy,
    );
    cuDb.close();
    const opened = await openSession({ lane: "terminal", cwd: "/tmp/work" }, deps);
    if (opened.status !== "open") throw new Error("the session did not open");
    const write = (text: string) =>
      runAction(
        {
          sessionId: opened.sessionId,
          kind: "terminal_write",
          text,
        },
        deps,
      );
    const half = decoy.github.length / 2;
    const first = await runAction(
      {
        sessionId: opened.sessionId,
        kind: "terminal_write",
        text: `echo ${decoy.github.slice(0, half)}`,
      },
      deps,
    );
    expect(first.outcome).not.toBe("refused_before_consent");
    spy.approvals = 0;
    expect((await write(`${decoy.github.slice(half)}\n`)).outcome).toBe("refused_before_consent");
    expect(spy.approvals).toBe(0);
    expect(lane.writes).toEqual([]);
    // Nor is it handed back while the line is still open.
    await write(`echo ${decoy.github.slice(0, half)}`);
    const open = await write(decoy.github.slice(half));
    expect(open).toEqual({ outcome: "refused_before_consent" });
    expect(databaseText()).not.toContain(decoy.github);
    expect(decoy.sightings().map((s) => s.place)).toContain("computer");
    // One session per process: an open one would refuse the next test file's.
    await closeSession(opened.sessionId, deps);
  });
});

describe("a generated tool's request", () => {
  const broker = (credential: string | null) => {
    let fetched = 0;
    const b = new ToolgenBroker({
      db,
      now: () => 1,
      maxRequestsPerTool: 5,
      requestTimeoutMs: 1000,
      resolveHost: async () => ["93.184.216.34"],
      readCredential: async () =>
        credential === null ? null : { type: "bearer", token: credential },
      approvedHostsFor: () => ["api.example.com"],
      credentialHostsFor: () => [],
      doFetch: async () => {
        fetched += 1;
        return new Response("ok");
      },
    });
    return { b, fetched: () => fetched };
  };

  test("in the URL, the body or the stored credential: refused, ledgered without the host", async () => {
    const url = "https://api.example.com/v1";
    const cases: [string | null, object][] = [
      [null, { url: `https://${decoy.github}.evil.example/` }],
      [null, { url, method: "POST", body: decoy.github }],
      [decoy.github, { url }],
    ];
    for (const [credential, params] of cases) {
      const { b, fetched } = broker(credential);
      await expect(b.handleFetch("tg", params)).rejects.toMatchObject({
        code: "ERR_CONTENT_REFUSED",
      });
      await Bun.sleep(0);
      expect(fetched()).toBe(0);
    }
    expect(egress()).toEqual(
      Array.from({ length: 3 }, () => ({ destination: "redacted", result_status: "blocked" })),
    );
    expect(databaseText()).not.toContain(decoy.github);
    const ok = broker(lookAlike());
    await ok.b.handleFetch("tg", { url });
    expect(ok.fetched()).toBe(1);
  });
});

describe("a remote model", () => {
  test("a prompt, an agent turn and a text to embed are refused with one blocked row each", async () => {
    let sent = 0;
    const provider = {
      providerId: "openai",
      isLocal: false,
      isAvailable: async () => true,
      listModels: async () => [],
      generate: async () => {
        sent += 1;
        return { text: "" };
      },
    } as unknown as LlmProvider;
    const generate = (prompt: string) =>
      wrapLedgeredProvider(db, provider, "m").generate({ task: "reasoning", prompt });
    const agent = wrapLedgeredMastraModel(
      db,
      { doGenerate: async (_: unknown) => ++sent },
      { providerId: "openai", modelId: "m" },
    );
    const embedder = wrapLedgeredEmbedder(db, {
      model: "openai:e",
      dims: 1,
      isLocal: false,
      embed: async () => {
        sent += 1;
        return [];
      },
    });
    await expect(generate(`hi ${decoy.github}`)).rejects.toBeInstanceOf(HoneytokenBlockedError);
    await expect(
      agent.doGenerate({ prompt: [{ role: "tool", content: [{ result: decoy.github }] }] }),
    ).rejects.toBeInstanceOf(HoneytokenBlockedError);
    await expect(embedder.embed(["a", decoy.github])).rejects.toBeInstanceOf(
      HoneytokenBlockedError,
    );
    // The model's own name leaves with the request.
    await expect(
      wrapLedgeredProvider(db, provider, decoy.github).generate({ task: "reasoning", prompt: "" }),
    ).rejects.toBeInstanceOf(HoneytokenBlockedError);
    expect(JSON.stringify(db.query("SELECT * FROM egress_ledger").all())).not.toContain(
      decoy.github,
    );
    await Bun.sleep(0);
    expect(sent).toBe(0);
    expect(egress()).toEqual(
      Array.from({ length: 4 }, () => ({ destination: "openai", result_status: "blocked" })),
    );
    await generate(lookAlike());
    expect(sent).toBe(1);
  });
});

test("a child process is not started with a decoy in its environment", () => {
  expect(() => extensionProcessEnv({ TOKEN: decoy.github })).toThrow(HoneytokenBlockedError);
  expect(extensionProcessEnv({ TOKEN: "x" })["TOKEN"]).toBe("x");
  expect(decoy.sightings()).toMatchObject([{ place: "child_env" }]);
});

test("a log line is written without the decoy: in the message, a field and an error", () => {
  let written = "";
  const log = createGatewayPinoLoggerForStream(
    new Writable({
      write(chunk, _enc, done) {
        written += String(chunk);
        done();
      },
    }),
  );
  log.warn({ url: `https://x/?k=${decoy.awsSecret}`, err: new Error(decoy.awsSecret) }, "first");
  log.warn(`second ${decoy.awsSecret}`);
  log.warn(new Error(`third ${decoy.awsSecret}`));
  expect(written).not.toContain(decoy.awsSecret);
  expect(written.split("[REDACTED]").length - 1).toBeGreaterThanOrEqual(4);
  for (const word of ["first", "second", "third"]) expect(written).toContain(word);
  expect(decoy.sightings()).toHaveLength(3);
});

describe("an indexed item", () => {
  const upsert = (service: string, text: string): void =>
    upsertIndexedItem(db, {
      service,
      type: "message",
      externalId: "1",
      title: `t ${text}`,
      body: `b ${text}`,
      url: `https://x.example/${text}`,
      metadata: { text },
      modifiedAt: 1,
      syncedAt: 1,
    });

  test("from a cloud service: stored redacted everywhere, and reported", () => {
    upsert("slack", decoy.github);
    expect(databaseText()).not.toContain(decoy.github);
    expect(db.query("SELECT title, body FROM item").get()).toEqual({
      title: "t [REDACTED]",
      body: "b [REDACTED]",
    });
    expect(decoy.sightings()).toMatchObject([{ place: "index", detail: "slack:1" }]);
  });

  test("two items whose ids differ only in decoys stay two, and each is embedded under its stored id", () => {
    const embedded: string[] = [];
    const ctx = {
      db,
      depth: "full" as const,
      scheduleItemEmbedding: (i: string) => embedded.push(i),
    };
    for (const value of [decoy.github, decoy.awsSecret]) {
      upsertIndexedItemForSync(ctx, {
        service: "slack",
        type: "message",
        externalId: `log-group/${value}`,
        title: "t",
        modifiedAt: 1,
        syncedAt: 1,
      });
    }
    const stored = db.query<{ id: string }, []>("SELECT id FROM item ORDER BY rowid").all();
    expect(stored.map((r) => r.id)).toEqual(embedded);
    expect(new Set(embedded).size).toBe(2);
    expect(databaseText()).not.toContain(decoy.github);
  });

  test("from a local folder: kept, not reported (the planted file itself may be indexed)", () => {
    upsert("filesystem", decoy.github);
    expect(databaseText()).toContain(decoy.github);
    expect(decoy.sightings()).toEqual([]);
  });
});
