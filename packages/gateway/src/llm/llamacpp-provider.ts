import { isLoopbackBaseUrl } from "./base-url-locality.ts";
import { asTransport, callSignal, httpFailure } from "./provider-error.ts";
import type { LlmGenerateOptions, LlmGenerateResult, LlmModelInfo, LlmProvider } from "./types.ts";

type LlamaCppCompletionResponse = {
  content?: string;
  timings?: { prompt_n?: number; predicted_n?: number };
};

export class LlamaCppProvider implements LlmProvider {
  readonly providerId = "llamacpp" as const;
  /**
   * DERIVED from the resolved base URL, never hardcoded. `llamacpp` is a local RUNTIME, but a
   * llama.cpp server is reachable over the network and `[llm.local.<name>] base_url` accepts a
   * remote host — so "the runtime is local" and "this instance is local" are different claims.
   * Hardcoding `true` here made `[llm] enforce_air_gap` skip its own exclusion for a LAN server
   * and let prompts leave the machine. See `base-url-locality.ts`.
   */
  readonly isLocal: boolean;
  private readonly baseUrl: string;
  private readonly modelName: string;

  constructor(baseUrl = "http://127.0.0.1:8080", modelName = "model.gguf") {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.modelName = modelName;
    this.isLocal = isLoopbackBaseUrl(this.baseUrl);
  }

  async isAvailable(): Promise<boolean> {
    try {
      const resp = await fetch(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(3000),
      });
      return resp.ok;
    } catch {
      return false;
    }
  }

  listModels(): Promise<LlmModelInfo[]> {
    return Promise.resolve([
      {
        provider: "llamacpp",
        modelName: this.modelName,
      },
    ]);
  }

  generate(opts: LlmGenerateOptions): Promise<LlmGenerateResult> {
    return asTransport("llamacpp", () => this.generateOnce(opts));
  }

  private async generateOnce(opts: LlmGenerateOptions): Promise<LlmGenerateResult> {
    const body = {
      prompt: opts.systemPrompt ? `${opts.systemPrompt}\n\n${opts.prompt}` : opts.prompt,
      n_predict: opts.maxTokens ?? 2048,
      temperature: opts.temperature ?? 0.7,
      stream: false,
    };
    const resp = await fetch(`${this.baseUrl}/completion`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: callSignal(120_000, opts.signal),
    });
    if (!resp.ok) throw httpFailure(`llama.cpp generate HTTP ${resp.status}`, resp.status);
    const data = (await resp.json()) as LlamaCppCompletionResponse;
    const text = typeof data.content === "string" ? data.content : "";
    return {
      text,
      tokensIn: data.timings?.prompt_n ?? 0,
      tokensOut: data.timings?.predicted_n ?? 0,
      modelUsed: this.modelName,
      isLocal: this.isLocal,
      provider: "llamacpp",
    };
  }
}
