import { describe, expect, test } from "bun:test";

import type { IPCClient } from "../ipc-client/index.ts";
import { registerConsentPromptHandler } from "./interactive-ipc-handlers.ts";

// The prompt handler's no-terminal backstop (OR-P2-NOTTY); split out of
// interactive-ipc-handlers.test.ts, which may not grow.
interface RecordedCall {
  method: string;
  params: unknown;
}

function makeMultiClient(): {
  client: IPCClient;
  fire: (method: string, params: unknown) => Promise<void>;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const handlers = new Map<string, (params: unknown) => void | Promise<void>>();
  const fake = {
    onNotification: (method: string, handler: (params: unknown) => void | Promise<void>) => {
      handlers.set(method, handler);
    },
    call: async (method: string, params: unknown): Promise<unknown> => {
      calls.push({ method, params });
      return undefined;
    },
  };
  const fire = async (method: string, params: unknown): Promise<void> => {
    const h = handlers.get(method);
    if (h === undefined) throw new Error(`no handler for "${method}"`);
    await h(params);
  };
  return { client: fake as unknown as IPCClient, fire, calls };
}

describe("registerConsentPromptHandler — no interactive terminal (OR-P2-NOTTY backstop)", () => {
  test("declines at once as an `auto` answer and draws no prompt", async () => {
    const { client, fire, calls } = makeMultiClient();
    registerConsentPromptHandler(client, undefined, undefined, { stdin: false, stdout: true });
    await fire("consent.request", { requestId: "r-nt", prompt: "Approve?" });
    expect(calls).toEqual([
      {
        method: "consent.respond",
        params: { requestId: "r-nt", approved: false, answerSource: "auto" },
      },
    ]);
  });

  test("an injected prompt still answers with no terminal (the caller owns the answer)", async () => {
    const { client, fire, calls } = makeMultiClient();
    registerConsentPromptHandler(client, async () => true, undefined, {
      stdin: false,
      stdout: false,
    });
    await fire("consent.request", { requestId: "r-inj", prompt: "Approve?" });
    expect(calls).toEqual([
      {
        method: "consent.respond",
        params: { requestId: "r-inj", approved: true, answerSource: "human" },
      },
    ]);
  });
});
