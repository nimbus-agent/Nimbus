import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent } from "@mastra/core/agent";
import type { ConsentCoordinator } from "../../ipc/consent.ts";
import type { LlmRouter } from "../../llm/router.ts";
import type { SessionChunk, SessionMemoryStore } from "../../memory/session-memory-store.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import type { ConnectorDispatcher } from "../types.ts";

const stubBase = join(tmpdir(), "nimbus-run-ask-test");
export const stubPaths: PlatformPaths = {
  runtimeDir: join(stubBase, "data"),
  baseConfigDir: join(stubBase, "cfg"),
  profile: { name: "default", separate: false, source: "default" as const },
  configDir: join(stubBase, "cfg"),
  dataDir: join(stubBase, "data"),
  logDir: join(stubBase, "logs"),
  socketPath: join(stubBase, "gateway.sock"),
  extensionsDir: join(stubBase, "ext"),
  tempDir: join(stubBase, "tmp"),
  sandboxDir: join(stubBase, "sandbox"),
};

export const stubConsent: ConsentCoordinator = {
  async requestConsent(): Promise<{ approved: boolean; answerSource: "human" }> {
    return { approved: false, answerSource: "human" as const };
  },
  requestConfirmedConsent: async () => ({
    approved: false,
    typed: "",
    answerSource: "human" as const,
  }),
  rejectAllPending(): void {},
  pendingCount(): number {
    return 0;
  },
};

export const stubDispatcher: ConnectorDispatcher = {
  async dispatch(): Promise<unknown> {
    return null;
  },
};

export function fakeConversationalAgent(reply = "agent reply"): Agent {
  const emptyAsyncIterable: AsyncIterable<unknown> = {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<unknown>> {
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
  return {
    generate: async () => ({ text: reply }),
    stream: async () => ({
      fullStream: emptyAsyncIterable,
      text: Promise.resolve(reply),
    }),
  } as unknown as Agent;
}

export function fakeLocalRouter(
  calls: string[],
  reply = "local reply",
  preferLocal = true,
  enforceAirGap = false,
): LlmRouter {
  return {
    prefersLocal: () => preferLocal,
    // Added when `classifyIntent` grew a required egress policy. A double that omits a method the
    // production caller invokes does not fail typecheck — this object reaches `LlmRouter` through
    // an `as unknown as` cast — it fails at runtime, which is how 20 tests in this file went red
    // at once. Keep this in step with LlmRouter.
    enforcesAirGap: () => enforceAirGap,
    generate: async (opts: { prompt: string }) => {
      calls.push(opts.prompt);
      return {
        text: reply,
        tokensIn: 1,
        tokensOut: 2,
        modelUsed: "local-test-model:latest",
        isLocal: true,
        provider: "ollama" as const,
      };
    },
  } as unknown as LlmRouter;
}

export function spySessionMemoryStore(): {
  store: SessionMemoryStore;
  appended: SessionChunk[];
} {
  const appended: SessionChunk[] = [];
  const store = {
    appendAll: async (chunks: readonly SessionChunk[]) => {
      appended.push(...chunks);
    },
  } as unknown as SessionMemoryStore;
  return { store, appended };
}
