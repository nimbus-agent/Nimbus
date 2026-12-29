/** Wire shapes of the local model list, pulls and loads. */

export interface LlmModelInfo {
  readonly provider: "ollama" | "llamacpp" | "remote";
  readonly modelName: string;
  readonly parameterCount?: number;
  readonly contextWindow?: number;
  readonly quantization?: string;
  readonly vramEstimateMb?: number;
  /** In memory now. Absent when the model's server cannot say. */
  readonly loaded?: boolean;
}

export interface LlmListModelsResult {
  readonly models: ReadonlyArray<LlmModelInfo>;
}

export interface LlmAvailabilityResult {
  readonly available: Readonly<Record<string, boolean>>;
}

export interface LlmPullStartedResult {
  readonly pullId: string;
}

export interface LlmPullProgressPayload {
  readonly pullId: string;
  readonly provider: "ollama" | "llamacpp";
  readonly modelName: string;
  readonly status: string;
  readonly completedBytes?: number;
  readonly totalBytes?: number;
}

export interface LlmPullTerminalPayload {
  readonly pullId: string;
  readonly provider: "ollama" | "llamacpp";
  readonly modelName: string;
  readonly error?: string;
}

export interface LlmModelLoadPayload {
  readonly provider: "ollama" | "llamacpp";
  readonly modelName: string;
}

/** A load that failed after `llm.loadModel` had answered that it was still running. */
export interface LlmModelLoadFailedPayload extends LlmModelLoadPayload {
  readonly error: string;
}
