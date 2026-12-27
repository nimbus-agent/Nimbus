// The context and the thrown-value capture that the dispatcher rethrow and miss tests share.
import { createMockVault } from "../../../vault/mock.ts";
import { ConsentCoordinatorImpl } from "../../consent.ts";
import { createStreamRegistry } from "../../engine-ask-stream.ts";
import type { ServerCtx } from "../context.ts";
import type { CreateIpcServerOptions } from "../options.ts";

export function makeCtx(overrides: Partial<CreateIpcServerOptions> = {}): ServerCtx {
  return {
    options: { listenPath: "", vault: createMockVault(), version: "test", ...overrides },
    consentImpl: new ConsentCoordinatorImpl(() => undefined),
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification: () => {},
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: () => "cli",
  };
}

/** Whatever a dispatch threw or rejected with; a dispatch that returns fails the test. */
export async function thrownBy(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (e) {
    return e;
  }
  throw new Error("expected the dispatch to throw");
}
