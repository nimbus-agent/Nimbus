import type { AskStreamRun } from "../engine/agent-request-context.ts";
import { MaskedChunkStream } from "../guard/masked-chunks.ts";
import type { LlmGenerateResult } from "../llm/types.ts";
import type { AgentInvokeResult } from "./agent-invoke.ts";
import { isWorkflowRegistryKey } from "./workflow-cancel.ts";

export type StreamNotification = {
  jsonrpc: "2.0";
  method: string;
  params: Record<string, unknown>;
};

export type AgentInvokeContextLike = {
  clientId: string;
  input: string;
  stream: true;
  sendChunk?: (text: string) => void;
  sessionId?: string;
  signal?: AbortSignal;
  /** Devil's-advocate mode — see `engine/devil-advocate.ts`. */
  devil?: boolean;
};

export type RequestContextLike = { sessionId?: string; askStream: AskStreamRun };

export type StreamRegistry = {
  register(streamId: string, ac: AbortController): void;
  cancel(streamId: string): boolean;
  unregister(streamId: string): void;
  /**
   * Compare-and-delete: removes the entry only if `ac` is still the
   * controller currently registered under `streamId`. A plain `unregister`
   * in a `finally` can otherwise evict a *different* run's live entry once
   * an id has been cancelled and reused — the cancelled run's cleanup fires
   * after the reuse has already registered its own controller under the
   * same key.
   */
  unregisterIf(streamId: string, ac: AbortController): void;
  has(streamId: string): boolean;
  size(): number;
  /** The answers being streamed; a workflow run in here is a request of its own. */
  askCount(): number;
};

export type AskStreamHandlerDeps = {
  registry: StreamRegistry;
  randomId: () => string;
  sessionWriteNotification: (n: StreamNotification) => void;
  runWithRequestContext: <T>(ctx: RequestContextLike, fn: () => Promise<T>) => Promise<T>;
  agentInvokeHandler: (ctx: AgentInvokeContextLike) => Promise<AgentInvokeResult>;
  /**
   * Whether the connection is the owner's (`isOwnerReadKind` of its kind), read at every token. For any other
   * connection the tokens are held and sent in masked chunks (`MaskedChunkStream`, I67 ruling F-1).
   */
  isOwnerConnection: () => boolean;
};

export type AskStreamParams = {
  input: string;
  sessionId?: string;
  devil?: boolean;
};

export type AskStreamResult = { streamId: string };

function streamMetaFromModelMeta(meta: LlmGenerateResult): Record<string, unknown> {
  return {
    modelUsed: meta.modelUsed,
    isLocal: meta.isLocal,
    provider: meta.provider,
    tokensIn: meta.tokensIn,
    tokensOut: meta.tokensOut,
  };
}

/**
 * Registers the stream, launches the agent run in the background, and returns the stream id at
 * once — the run's outcome reaches the client only through `engine.stream*` notifications.
 */
function startAskStream(
  deps: AskStreamHandlerDeps,
  clientId: string,
  params: AskStreamParams,
): AskStreamResult {
  const streamId = deps.randomId();
  const ac = new AbortController();
  deps.registry.register(streamId, ac);

  const chunks = new MaskedChunkStream((text) => {
    deps.sessionWriteNotification({
      jsonrpc: "2.0",
      method: "engine.streamToken",
      params: { streamId, text },
    });
  }, deps.isOwnerConnection);
  const sendChunk = (text: string): void => {
    if (ac.signal.aborted) return;
    chunks.push(text);
  };

  void (async (): Promise<void> => {
    try {
      let modelMeta: LlmGenerateResult | undefined;
      let turnSaved: true | undefined;
      const ctx: RequestContextLike = { askStream: { streamId, clientId } };
      if (params.sessionId !== undefined) ctx.sessionId = params.sessionId;
      await deps.runWithRequestContext(ctx, async () => {
        const payload: AgentInvokeContextLike = {
          clientId,
          input: params.input,
          stream: true,
          sendChunk,
          signal: ac.signal,
        };
        if (params.sessionId !== undefined) payload.sessionId = params.sessionId;
        if (params.devil === true) payload.devil = true;
        const invokeResult = await deps.agentInvokeHandler(payload);
        modelMeta = invokeResult.modelMeta;
        turnSaved = invokeResult.turnSaved;
      });
      chunks.end();
      if (ac.signal.aborted) {
        deps.sessionWriteNotification({
          jsonrpc: "2.0",
          method: "engine.streamError",
          params: { streamId, code: "cancelled", error: "Stream cancelled" },
        });
      } else {
        deps.sessionWriteNotification({
          jsonrpc: "2.0",
          method: "engine.streamDone",
          params: {
            streamId,
            // The client must not append this turn to the session (see `AgentInvokeResult`).
            ...(turnSaved === undefined ? {} : { turnSaved }),
            meta:
              modelMeta === undefined
                ? { modelUsed: "default", isLocal: false, provider: "remote" }
                : streamMetaFromModelMeta(modelMeta),
          },
        });
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : "Stream error";
      const code = ac.signal.aborted ? "cancelled" : "stream_error";
      chunks.end();
      deps.sessionWriteNotification({
        jsonrpc: "2.0",
        method: "engine.streamError",
        params: { streamId, code, error: message },
      });
    } finally {
      deps.registry.unregister(streamId);
    }
  })();

  return { streamId };
}

export function createAskStreamHandler(
  deps: AskStreamHandlerDeps,
): (clientId: string, params: AskStreamParams) => Promise<AskStreamResult> {
  // `Promise.try` keeps the handler's Promise contract (a throwing dep still rejects rather than
  // throwing synchronously) without an `async` that awaits nothing.
  return (clientId, params) => Promise.try(() => startAskStream(deps, clientId, params));
}

export function createStreamRegistry(): StreamRegistry {
  const map = new Map<string, AbortController>();
  return {
    register(id, ac): void {
      map.set(id, ac);
    },
    cancel(id): boolean {
      const ac = map.get(id);
      if (ac === undefined) return false;
      ac.abort();
      map.delete(id);
      return true;
    },
    unregister(id): void {
      map.delete(id);
    },
    unregisterIf(id, ac): void {
      if (map.get(id) === ac) {
        map.delete(id);
      }
    },
    has(id): boolean {
      return map.has(id);
    },
    size(): number {
      return map.size;
    },
    askCount(): number {
      return [...map.keys()].filter((id) => !isWorkflowRegistryKey(id)).length;
    },
  };
}
