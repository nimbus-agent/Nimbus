/**
 * The `ask` turn that finds files by name (B2 step 1): who is offered it, what an empty index does,
 * and that no found name reaches a model or the session.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent } from "@mastra/core/agent";

import { dbRun } from "../db/write.ts";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { LocalIndex } from "../index/local-index.ts";
import type { SessionMemoryStore } from "../memory/session-memory-store.ts";
import { agentRequestContext } from "./agent-request-context.ts";
import { AskExplainRecorder } from "./ask-explain-recorder.ts";
import type { ClassifiedIntent } from "./router.ts";
import { type RunAskParams, runAsk } from "./run-ask.ts";
import { stubConsent, stubDispatcher, stubPaths } from "./testing/run-ask-setup.test-helpers.ts";

const FOUND = "quarterly-zebra-report.md";

let base: string;
let configDir: string;
let docs: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "nimbus-ask-files-"));
  configDir = join(base, "cfg");
  docs = join(base, "docs");
  mkdirSync(configDir);
  mkdirSync(docs);
  writeFileSync(join(docs, FOUND), "x");
  configureFolder(docs);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 3 });
});

function configureFolder(path: string): void {
  writeFileSync(
    join(configDir, "nimbus.toml"),
    `[[filesystem.roots]]\npath = "${path.replaceAll("\\", "/")}"\n`,
  );
}

type Turn = {
  readonly params: RunAskParams;
  /** Every prompt the conversational agent was given. */
  readonly prompts: string[];
  /** Every question the classifier was given. */
  readonly classified: string[];
  readonly chunks: string[];
};

type TurnOptions = Partial<RunAskParams> & {
  readonly empty?: boolean;
  readonly noModel?: boolean;
  readonly verdict?: Partial<ClassifiedIntent>;
  readonly demo?: boolean;
};

function turn(options: TurnOptions = {}): Turn {
  const { empty, noModel, verdict, demo, ...over } = options;
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  if (empty !== true) {
    dbRun(
      db,
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
  }
  const prompts: string[] = [];
  const classified: string[] = [];
  const chunks: string[] = [];
  const agent = {
    generate: async (prompt: unknown) => {
      prompts.push(JSON.stringify(prompt));
      return { text: "agent reply" };
    },
  } as unknown as Agent;
  const params: RunAskParams = {
    input: "find files named report",
    stream: false,
    clientId: "c1",
    paths: { ...stubPaths, configDir, ...(demo === true ? { demo: true } : {}) },
    consentCoordinator: stubConsent,
    localIndex: new LocalIndex(db),
    dispatcher: stubDispatcher,
    egressSink: NULL_EGRESS_SINK,
    getTribalKbConfig: () => undefined,
    sendChunk: (t) => chunks.push(t),
    offerFileSearch: true,
    classify: async (input) => {
      classified.push(input);
      return {
        intent: "file_search",
        entities: { pattern: "report" },
        requiresHITL: false,
        confidence: 0.95,
        ...verdict,
      };
    },
    ...(noModel === true ? {} : { conversationalAgent: agent }),
    ...over,
  };
  return { params, prompts, classified, chunks };
}

const run = (t: Turn) => agentRequestContext.run({ sessionId: "s1" }, () => runAsk(t.params));

describe("runAsk — find files by name", () => {
  test("the list is written by code: no model sees it and the client must not save it", async () => {
    const recorder = new AskExplainRecorder();
    const t = turn({ explainRecorder: recorder, stream: true });
    const out = await run(t);

    expect(out.reply).toContain(join(docs, FOUND));
    expect(out.reply).toStartWith('Found 1 file matching "report", newest first:');
    expect(out.turnSaved).toBe(true);
    expect(t.chunks.join("")).toBe(out.reply);
    expect(t.classified).toEqual(["find files named report"]);
    expect(t.prompts).toEqual([]);

    const last = recorder.last();
    expect(last?.route === "plan_dispatch" ? last.plan : undefined).toBe("file search: 1 found");
    expect(JSON.stringify(last)).not.toContain(FOUND);
  });

  test("the list is absent from the session and from the next question's prompt", async () => {
    const saved: { role: "user" | "assistant"; text: string }[] = [];
    const store = {
      appendAll: async (chunks: readonly { role: "user" | "assistant"; text: string }[]) => {
        saved.push(...chunks);
      },
      getRecentTurns: async () => saved,
    } as unknown as SessionMemoryStore;

    await run(turn({ sessionMemoryStore: store }));
    expect(saved).toEqual([]);

    const next = turn({
      sessionMemoryStore: store,
      input: "what did you find?",
      verdict: { intent: "unknown" },
    });
    await run(next);
    expect(next.prompts).toHaveLength(1);
    expect(next.prompts[0]).not.toContain(FOUND);
  });

  test("nothing found: one line, then the normal answer from the index", async () => {
    const t = turn({ verdict: { entities: { pattern: "nothing-like-this" } } });
    const out = await run(t);
    expect(out.reply).toBe(
      'No file name matching "nothing-like-this" was found in your folders.\n\nagent reply',
    );
  });

  test("nothing found: the normal answer is kept like any other, without the line about files", async () => {
    const saved: string[] = [];
    const store = {
      appendAll: async (turns: readonly { text: string }[]) => {
        saved.push(...turns.map((t) => t.text));
      },
      getRecentTurns: async () => [],
    } as unknown as SessionMemoryStore;
    const verdict = { entities: { pattern: "nothing-like-this" } };
    const out = await run(turn({ sessionMemoryStore: store, verdict }));
    expect(saved).toEqual(["find files named report", "agent reply"]);
    expect(out.turnSaved).toBe(true);
  });

  test("nothing found and no model: the one line is the whole answer", async () => {
    const t = turn({ noModel: true, verdict: { entities: { pattern: "nothing-like-this" } } });
    const out = await run(t);
    expect(out.reply).toBe('No file name matching "nothing-like-this" was found in your folders.');
    expect(out.turnSaved).toBe(true);
  });

  test("files are found with no model to converse with", async () => {
    expect((await run(turn({ noModel: true }))).reply).toContain(FOUND);
  });

  test("a path outside names the folders that can be searched", async () => {
    const out = await run(turn({ verdict: { entities: { pattern: "x", path: base } } }));
    expect(out.reply).toContain("It can search:");
    expect(out.reply).toContain(docs);
  });

  test("no folder set: one line, then the normal answer from the index", async () => {
    writeFileSync(join(configDir, "nimbus.toml"), "");
    const t = turn({ input: "Which mails mention a refund?" });
    const out = await run(t);
    expect(out.reply).toBe(
      "No folder is set up for file search (add a [[filesystem.roots]] block to nimbus.toml), so this answer comes from the index.\n\nagent reply",
    );
    expect(t.prompts).toHaveLength(1);
    expect(t.prompts[0]).toContain("Which mails mention a refund?");
  });

  test("no folder set and no model: says how to add one", async () => {
    writeFileSync(join(configDir, "nimbus.toml"), "");
    const out = await run(turn({ noModel: true }));
    expect(out.reply).toContain("[[filesystem.roots]]");
    expect(out.reply).toContain("git repositories only");
  });

  test("no pattern: asks for one", async () => {
    const out = await run(turn({ verdict: { entities: {} } }));
    expect(out.reply).toBe("What file name or pattern should I search for?");
  });

  test("an unsure verdict is not a search", async () => {
    expect((await run(turn({ verdict: { confidence: 0.5 } }))).reply).toBe("agent reply");
  });

  test("a turn that was not offered the search takes the unknown way, however sure", async () => {
    for (const offerFileSearch of [false, undefined]) {
      const t = turn(offerFileSearch === undefined ? {} : { offerFileSearch });
      const params = { ...t.params };
      if (offerFileSearch === undefined) delete params.offerFileSearch;
      const out = await run({ ...t, params });
      expect(out.reply).toBe("agent reply");
    }
  });
});

describe("runAsk — find files by name on an empty index", () => {
  test("with a model", async () => {
    const t = turn({ empty: true });
    const out = await run(t);
    expect(out.reply).toContain(FOUND);
    expect(t.prompts).toEqual([]);
  });

  test("nothing found keeps its one line, even with a model", async () => {
    const t = turn({ empty: true, verdict: { entities: { pattern: "nothing-like-this" } } });
    expect((await run(t)).reply).toBe(
      'No file name matching "nothing-like-this" was found in your folders.',
    );
    expect(t.prompts).toEqual([]);
  });

  test("without a model the classifier fails and the guidance is returned, never an error", async () => {
    const t = turn({
      empty: true,
      noModel: true,
      classify: () => Promise.reject(new Error("no model")),
    });
    expect((await run(t)).reply).toContain("No data indexed yet");
  });

  test("another intent, or an unsure one, returns the guidance", async () => {
    for (const verdict of [{ intent: "unknown" as const }, { confidence: 0.5 }]) {
      const t = turn({ empty: true, verdict });
      const out = await run(t);
      expect(out.reply).toContain("No data indexed yet");
      expect(out.reply).toContain("[[filesystem.roots]]");
      expect(t.prompts).toEqual([]);
    }
  });

  test.each<[string, TurnOptions]>([
    ["--at", { pointInTimeMs: 1 }],
    ["--devil", { devil: true }],
    ["--computer", { computerSessionId: "s9" }],
    ["demo", { demo: true }],
    ["a connection not offered the search", { offerFileSearch: false }],
  ])("%s: the guidance, with no classifier call", async (_name, options) => {
    const t = turn({ empty: true, ...options });
    expect((await run(t)).reply).toContain("No data indexed yet");
    expect(t.classified).toEqual([]);
  });

  test("no folder on disk: the guidance, with no classifier call", async () => {
    configureFolder(join(base, "absent"));
    const t = turn({ empty: true });
    expect((await run(t)).reply).toContain("No data indexed yet");
    expect(t.classified).toEqual([]);
  });
});
