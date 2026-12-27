import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { LocalIndex } from "../index/local-index.ts";
import type { PlatformPaths } from "../platform/paths.ts";
import { GatewayAgentUnavailableError } from "./gateway-agent-error.ts";
import { TONE_DIRECTIVES, VOICE_DIRECTIVES } from "./persona.ts";
import { runAsk } from "./run-ask.ts";
import {
  fakeConversationalAgent,
  fakeLocalRouter,
  stubConsent,
  stubDispatcher,
  stubPaths,
} from "./testing/run-ask-setup.test-helpers.ts";

describe("devil's-advocate mode routing", () => {
  test("--devil forces the conversational path over a high-confidence action intent", async () => {
    // Without this, `--devil` is a flag that silently does nothing for any query the classifier
    // reads as an action: plan dispatch has no prose to argue with, so the mode would apply to
    // an arbitrary, model-decided subset of questions.
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    // A non-empty index: runAsk short-circuits to onboarding guidance on an empty one, before
    // any routing decision is reached.
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    let classifierCalls = 0;
    const out = await runAsk({
      input: "deploy the checkout service now",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      conversationalAgent: fakeConversationalAgent("here is why that is a bad idea"),
      devil: true,
      classify: async () => {
        classifierCalls += 1;
        return {
          intent: "file_search",
          entities: { pattern: "*.ts" },
          requiresHITL: false,
          confidence: 0.99,
        };
      },
    });

    expect(out.reply).toBe("here is why that is a bad idea");
    // And the classifier is not consulted at all — its answer cannot change the routing, so
    // calling it would be a wasted LLM round-trip on every --devil turn.
    expect(classifierCalls).toBe(0);
    localIndex.close();
  });

  test("--devil still cannot conjure a conversational path with no LLM available", async () => {
    // Forcing the route must not bypass the "is there anything to talk to" guard: with no agent
    // and no local router, the honest outcome is the existing no-LLM error, not a crash.
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    let threw: unknown;
    try {
      await runAsk({
        input: "deploy the checkout service now",
        stream: false,
        clientId: "test-client",
        paths: stubPaths,
        consentCoordinator: stubConsent,
        localIndex,
        dispatcher: stubDispatcher,
        egressSink: NULL_EGRESS_SINK,
        getTribalKbConfig: () => undefined,
        sendChunk: () => {},
        devil: true,
        classify: async () => ({
          intent: "unknown",
          entities: {},
          requiresHITL: false,
          confidence: 0,
        }),
      });
    } catch (e) {
      threw = e;
    }
    expect(threw).toBeInstanceOf(GatewayAgentUnavailableError);
    localIndex.close();
  });

  test("without --devil the classifier still decides the route", async () => {
    // The inverse defect: forcing conversational for everyone would silently disable plan
    // dispatch for every user who never asked for devil mode.
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    // A non-empty index: runAsk short-circuits to onboarding guidance on an empty one, before
    // any routing decision is reached.
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    const localIndex = new LocalIndex(db);
    let classifierCalls = 0;
    await runAsk({
      input: "deploy the checkout service now",
      stream: false,
      clientId: "test-client",
      paths: stubPaths,
      consentCoordinator: stubConsent,
      localIndex,
      dispatcher: stubDispatcher,
      egressSink: NULL_EGRESS_SINK,
      getTribalKbConfig: () => undefined,
      sendChunk: () => {},
      conversationalAgent: fakeConversationalAgent("should not be used"),
      classify: async () => {
        classifierCalls += 1;
        return {
          intent: "file_search",
          entities: { pattern: "*.ts" },
          requiresHITL: false,
          confidence: 0.99,
        };
      },
    });
    expect(classifierCalls).toBe(1);
    localIndex.close();
  });
});

// C1 (whole-branch review): `run-ask.ts`'s `persona: resolvePersona(p.paths.configDir)` is the
// ONLY thing that gives `nimbus ask` a persona at all — every other persona test injects
// `persona` directly into `runConversationalAgent`, so deleting that line left the whole suite
// green while the feature silently died. These tests go through `runAsk` with a REAL `[persona]`
// file on disk under a REAL `paths.configDir`, so the resolution itself is what is pinned.
describe("persona (A2) is resolved from disk by runAsk itself", () => {
  function withPersonaConfigDir(): { paths: PlatformPaths; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-run-ask-persona-"));
    return {
      dir,
      paths: {
        runtimeDir: join(dir, "data"),
        baseConfigDir: dir,
        profile: { name: "default", separate: false, source: "default" as const },
        configDir: dir,
        dataDir: join(dir, "data"),
        logDir: join(dir, "logs"),
        socketPath: join(dir, "gateway.sock"),
        extensionsDir: join(dir, "ext"),
        tempDir: join(dir, "tmp"),
        sandboxDir: join(dir, "sandbox"),
      },
    };
  }

  function nonEmptyIndex(): LocalIndex {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    // runAsk short-circuits to onboarding guidance on an empty index, before any LLM path.
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('x:1', 'x', 'note', '1', 't', 1, 1)",
    );
    return new LocalIndex(db);
  }

  async function askCapturingPrompt(paths: PlatformPaths): Promise<string> {
    const localIndex = nonEmptyIndex();
    const prompts: string[] = [];
    try {
      await runAsk({
        input: "what shipped yesterday?",
        stream: false,
        clientId: "test-client",
        paths,
        consentCoordinator: stubConsent,
        localIndex,
        dispatcher: stubDispatcher,
        egressSink: NULL_EGRESS_SINK,
        getTribalKbConfig: () => undefined,
        sendChunk: () => {},
        llmRouter: fakeLocalRouter(prompts, "answer", true),
        classify: async () => ({
          intent: "unknown",
          entities: {},
          requiresHITL: false,
          confidence: 0,
        }),
      });
    } finally {
      localIndex.close();
    }
    const first = prompts[0];
    if (first === undefined) throw new Error("the router was never called — no prompt to assert");
    return first;
  }

  test("a [persona] on disk reaches the prompt through runAsk", async () => {
    const { paths, dir } = withPersonaConfigDir();
    try {
      writeFileSync(join(dir, "nimbus.toml"), '[persona]\ntone = "terse"\nvoice = "collective"\n');
      const prompt = await askCapturingPrompt(paths);
      expect(prompt).toContain(TONE_DIRECTIVES.terse);
      expect(prompt).toContain(VOICE_DIRECTIVES.collective);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("no [persona] section leaves the prompt byte-identical to a neutral one", async () => {
    const absent = withPersonaConfigDir();
    const neutral = withPersonaConfigDir();
    try {
      writeFileSync(join(absent.dir, "nimbus.toml"), "[llm]\nprefer_local = true\n");
      writeFileSync(
        join(neutral.dir, "nimbus.toml"),
        '[llm]\nprefer_local = true\n\n[persona]\ntone = "neutral"\nvoice = "neutral"\n',
      );
      expect(await askCapturingPrompt(neutral.paths)).toBe(await askCapturingPrompt(absent.paths));
    } finally {
      rmSync(absent.dir, { recursive: true, force: true });
      rmSync(neutral.dir, { recursive: true, force: true });
    }
  });

  // D3: the persona is resolved PER INVOCATION, so editing the file changes the very next
  // answer with no gateway restart. A cached read would pass the first test above and fail this.
  test("editing [persona] between two asks changes the next prompt, with no restart", async () => {
    const { paths, dir } = withPersonaConfigDir();
    try {
      writeFileSync(join(dir, "nimbus.toml"), '[persona]\ntone = "terse"\n');
      const before = await askCapturingPrompt(paths);
      expect(before).toContain(TONE_DIRECTIVES.terse);

      writeFileSync(join(dir, "nimbus.toml"), '[persona]\ntone = "formal"\n');
      const after = await askCapturingPrompt(paths);
      expect(after).toContain(TONE_DIRECTIVES.formal);
      expect(after).not.toContain(TONE_DIRECTIVES.terse);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
