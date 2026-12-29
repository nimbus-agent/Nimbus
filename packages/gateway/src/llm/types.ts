import type { LlmFailover } from "./route-failover.ts";

export type LlmTaskType = "classification" | "reasoning" | "summarisation" | "agent_step";

export type ModelRoute = {
  readonly routeId: string;
  readonly provider: LlmProvider;
  readonly modelName: string;
  readonly meta: ProviderMeta;
};

export type ProviderMeta = {
  parameterCount?: number;
  contextWindow?: number;
};

export type LlmModelInfo = {
  provider: string;
  modelName: string;
  parameterCount?: number;
  contextWindow?: number;
  quantization?: string;
  vramEstimateMb?: number;
  /** In memory now, ready to answer. Absent when the provider cannot say. */
  loaded?: boolean;
};

export type LlmGenerateOptions = {
  task: LlmTaskType;
  prompt: string;
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  stream?: boolean;
  onToken?: (token: string) => void;
  /** Aborted when the caller no longer wants the answer: the request is closed, and no other route is tried. */
  signal?: AbortSignal;
  /**
   * The `method` this call records in `egress_ledger` when it reaches a NON-LOCAL route.
   * Omitted, the wrapper derives `llm.generate.<task>`.
   *
   * It exists so a synthesized brief keeps naming ITS OWN kind
   * (`agents.catchup.synthesis`) after the append moved off the synthesis call site and
   * into `egress/model-egress.ts`. Without it every model row would read
   * `llm.generate.reasoning` and `nimbus prove` could no longer say which brief sent what.
   *
   * It does NOT control WHETHER a row is appended -- that is derived from
   * `provider.isLocal` inside the wrapper and is not something a caller can influence.
   */
  egressMethod?: string;
};

export type LlmGenerateResult = {
  text: string;
  tokensIn: number;
  tokensOut: number;
  modelUsed: string;
  isLocal: boolean;
  provider: string;
  /** Set only when routes ahead of the answering one were down or failed. */
  failover?: LlmFailover;
};

export type PullProgressChunk = {
  status: string;
  completedBytes?: number;
  totalBytes?: number;
};

export interface LlmProvider {
  /**
   * A provider VENDOR id — `"ollama"`, `"llamacpp"`, `"anthropic"`, `"openai"`, ...
   * Deliberately an open string, not a union: the closed union it replaced capped
   * `LlmRouter.providers` at one provider per kind, so registering a second vendor
   * silently evicted the first.
   *
   * NOT unique across routes — two Ollama routes share `"ollama"`. Route identity is
   * `ModelRoute.routeId`. This is the value that reaches the egress ledger as
   * `destination`, so it names a place data can go.
   */
  readonly providerId: string;
  /**
   * Whether this provider runs on this machine. REQUIRED, so omitting it is a
   * compile error rather than a silent `undefined`.
   *
   * Declared by the provider rather than looked up in a module-private set,
   * because that set existed in three places that had to agree. Note the failure
   * direction is safe either way: an unset value is falsy, i.e. REMOTE — which
   * air-gap refuses and the egress appender ledgers.
   */
  readonly isLocal: boolean;
  /**
   * Which server the calls about MODELS reach (list, pull, load, unload). Two routes on one Ollama
   * are two providers with one key, so the registry asks that server once and has nothing to guess.
   * Only ever compared, never shown: a base URL can hold a password. Absent, the provider object is
   * its own server.
   */
  readonly serverKey?: string;
  isAvailable(): Promise<boolean>;
  listModels(): Promise<LlmModelInfo[]>;
  generate(opts: LlmGenerateOptions): Promise<LlmGenerateResult>;
  pullModel?(
    modelName: string,
    opts: { signal?: AbortSignal; onProgress?: (p: PullProgressChunk) => void },
  ): Promise<void>;
  /** The names of the models in memory now. Absent where the provider cannot say. */
  loadedModels?(): Promise<readonly string[]>;
  /** Puts a model into memory, and returns when it is ready. Absent where Nimbus cannot do that. */
  loadModel?(modelName: string): Promise<void>;
  /** Takes a model out of memory, and returns when it is gone. Absent where Nimbus cannot do that. */
  unloadModel?(modelName: string): Promise<void>;
}
