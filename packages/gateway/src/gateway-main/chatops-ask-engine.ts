/** The ChatOps read path's binding over `runAsk`. */

import { agentRequestContext } from "../engine/agent-request-context.ts";
import { type RunAskParams, runAsk } from "../engine/run-ask.ts";

/**
 * The ChatOps read path (Slice 5): `@nimbus <question>` answers run through the same `runAsk`
 * pipeline as `agent.invoke` (I11 envelope, HITL gate on any planned action). Unlike the three
 * `ipc/server/inline-handlers.ts` `runAsk`/handler callers (`dispatchAgentInvoke`,
 * `dispatchWorkflowRunRpc`, `dispatchEngineAskStream`), nothing upstream of this binding
 * establishes an `agentRequestContext` request store — ChatOps is not an IPC dispatch, it is a
 * callback the `chatops` module invokes directly. Without a store here,
 * a negation tool's refusal/exclusion disclosure has nowhere to land and is dropped (see
 * `engine/negation-disclosure.ts`'s `store === undefined` branch): this wrapper is that store.
 *
 * `runAskFn` is injected (defaults to the real `runAsk`) so the wiring — does a disclosure
 * recorded during the call reach the returned reply — is unit-testable without a real Gateway.
 */
export function createChatOpsAskEngine(
  buildParams: (query: string) => RunAskParams,
  runAskFn: (params: RunAskParams) => Promise<{ reply: string }> = runAsk,
): (query: string, namespace: string) => Promise<string> {
  // No outer `async`: `AsyncLocalStorage.run` returns the callback's own promise, so the async
  // callback below is already the whole result — wrapping it again only added a second promise.
  return (query, _namespace) =>
    agentRequestContext.run({}, async () => {
      const r = await runAskFn(buildParams(query));
      return r.reply;
    });
}
