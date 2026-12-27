import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NULL_EGRESS_SINK } from "../../egress/egress-ledger.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import type { ConsentCoordinator } from "../../ipc/consent.ts";
import type { LlmRouter } from "../../llm/router.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import type { ConnectorDispatcher } from "../types.ts";

const base = join(tmpdir(), "nimbus-run-ask-pit-test");
export const paths: PlatformPaths = {
  runtimeDir: join(base, "data"),
  baseConfigDir: join(base, "cfg"),
  profile: { name: "default", separate: false, source: "default" as const },
  configDir: join(base, "cfg"),
  dataDir: join(base, "data"),
  logDir: join(base, "logs"),
  socketPath: join(base, "gateway.sock"),
  extensionsDir: join(base, "ext"),
  tempDir: join(base, "tmp"),
  sandboxDir: join(base, "sandbox"),
};

const consent: ConsentCoordinator = {
  async requestConsent() {
    return { approved: false, answerSource: "human" as const };
  },
  requestConfirmedConsent: async () => ({
    approved: false,
    typed: "",
    answerSource: "human" as const,
  }),
  rejectAllPending(): void {},
  pendingCount: () => 0,
};

// Instants far in the past of the real clock.
export const BASE = Date.UTC(2026, 0, 1);

export function seed(): LocalIndex {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const put = (ext: string, title: string, opened: number, at: number): void =>
    upsertIndexedItem(db, {
      service: "github",
      type: "pr",
      externalId: ext,
      title,
      modifiedAt: at,
      syncedAt: at,
      metadata: { state: "open", opened_at_ms: opened },
    });
  put("seed", "unrelated", BASE - 10, BASE);
  put("old", "payment-service retry fix", BASE + 100, BASE + 200);
  put("late", "payment-service rewrite", BASE + 1200, BASE + 1300);
  return new LocalIndex(db);
}

export function fakeRouter(prompts: string[]): LlmRouter {
  return {
    prefersLocal: () => true,
    enforcesAirGap: () => false,
    generate: async (opts: { prompt: string }) => {
      prompts.push(opts.prompt);
      return {
        text: "local reply",
        tokensIn: 1,
        tokensOut: 2,
        modelUsed: "local-test-model:latest",
        isLocal: true,
        provider: "ollama" as const,
      };
    },
  } as unknown as LlmRouter;
}

export function params(localIndex: LocalIndex, over: Record<string, unknown> = {}) {
  return {
    input: "payment-service",
    stream: false,
    clientId: "test-client",
    paths,
    consentCoordinator: consent,
    localIndex,
    dispatcher: { dispatch: async () => null } as ConnectorDispatcher,
    egressSink: NULL_EGRESS_SINK,
    getTribalKbConfig: () => undefined,
    sendChunk: () => {},
    ...over,
  };
}
