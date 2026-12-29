import { isLoopbackBaseUrl } from "./base-url-locality.ts";
import { loadOllamaModel, ollamaModelsInMemory, unloadOllamaModel } from "./ollama-memory.ts";
import { asTransport, callSignal, httpFailure } from "./provider-error.ts";
import type {
  LlmGenerateOptions,
  LlmGenerateResult,
  LlmModelInfo,
  LlmProvider,
  PullProgressChunk,
} from "./types.ts";

type OllamaTagsModel = {
  name?: unknown;
  details?: { parameter_size?: unknown; quantization_level?: unknown };
  size?: unknown;
};

type OllamaTagsResponse = {
  models?: OllamaTagsModel[];
};

type OllamaGenerateChunk = {
  response?: string;
  done?: boolean;
  prompt_eval_count?: number;
  eval_count?: number;
};

function parseBillions(raw: unknown): number | undefined {
  if (typeof raw !== "string") return undefined;
  const m = /^([\d.]+)B$/i.exec(raw.trim());
  if (m === null) return undefined;
  const n = Number.parseFloat(m[1] ?? "");
  return Number.isFinite(n) ? n : undefined;
}

function parseVramMb(sizeBytes: unknown): number | undefined {
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes)) return undefined;
  return Math.round(sizeBytes / (1024 * 1024));
}

function processStreamLine(
  line: string,
  state: { text: string; tokensIn: number; tokensOut: number },
  onToken?: (token: string) => void,
): void {
  const trimmed = line.trim();
  if (trimmed === "") return;
  try {
    const chunk = JSON.parse(trimmed) as OllamaGenerateChunk;
    const token = chunk.response ?? "";
    if (token !== "") {
      state.text += token;
      onToken?.(token);
    }
    if (chunk.done === true) {
      state.tokensIn = chunk.prompt_eval_count ?? 0;
      state.tokensOut = chunk.eval_count ?? 0;
    }
  } catch {
    /* ignore malformed chunk lines */
  }
}

function parseOllamaModel(raw: OllamaTagsModel): LlmModelInfo | undefined {
  if (typeof raw.name !== "string" || raw.name === "") return undefined;
  const parameterCount = parseBillions(raw.details?.parameter_size);
  const quantizationLevel = raw.details?.quantization_level;
  const quantization = typeof quantizationLevel === "string" ? quantizationLevel : undefined;
  const vramEstimateMb = parseVramMb(raw.size);
  return {
    provider: "ollama",
    modelName: raw.name,
    ...(parameterCount !== undefined && { parameterCount }),
    ...(quantization !== undefined && { quantization }),
    ...(vramEstimateMb !== undefined && { vramEstimateMb }),
  };
}

/**
 * The prompt window Nimbus asks Ollama for, in tokens, when the caller names no other.
 *
 * Sending NOTHING is not neutral. Ollama then applies its own default of 4096 regardless of
 * what the model supports — `llama3.2` handles 128k — and silently drops whatever does not fit
 * from the front of the prompt. That window has to hold the system prompt, up to twelve prior
 * turns, the question, the indexed context AND the 2048 tokens `num_predict` reserves for the
 * answer, so eight context items at 900 preview chars can exhaust it in any conversation with
 * history, with no error and no report.
 *
 * That is strictly worse than the truncation invariant F14 discloses: this one happens after
 * Nimbus has handed the prompt over, where nothing can see it. It also BOUNDS that disclosure —
 * "written from 8 indexed items" describes what Nimbus sent, and only stays true of what the
 * model read while the prompt is not trimmed underneath it.
 *
 * 8192 doubles the headroom while staying cheap on the small local models this path targets. It
 * is a DEFAULT, not a ceiling: `[llm] local_context_tokens` overrides it, because the RAM and
 * prompt-eval cost land on the user's machine and only its owner can price them.
 */
export const DEFAULT_LOCAL_CONTEXT_TOKENS = 8192;

/**
 * Ollama's opt-out from a reasoning model's `<think>` phase.
 *
 * Sent on every generate, and the reason is CORRECTNESS before speed: thinking tokens are drawn
 * from the SAME `num_predict` budget as the answer, so a reasoning model can spend the budget
 * deliberating and return a TRUNCATED reply — or, at the classifier's 512-token cap, no parseable
 * JSON at all. Measured on qwen3:14b against a live daemon:
 *
 *   summarise, thinking on  -> 17,974 ms, answer cut off mid-sentence
 *   summarise, thinking off ->  1,497 ms, complete answer
 *   classify,  thinking on  -> 19,416 ms
 *   classify,  thinking off ->  3,103 ms
 *
 * Harmless on a model with no thinking mode: `llama3.2` returns HTTP 200 either way, so this
 * needs no per-model branch. If a route ever wants deliberation back, the place to add it is a
 * `[llm.local.<name>]` key, not a silent default — the default should not cost every `ask`
 * ~16 s and risk a half-finished answer.
 */
const OLLAMA_THINK = false;

export class OllamaProvider implements LlmProvider {
  readonly providerId = "ollama" as const;
  /**
   * DERIVED from the resolved base URL, never hardcoded. An Ollama daemon is reachable over the
   * network and `[llm.local.<name>] base_url` accepts a remote host, so "ollama" says nothing
   * about where the weights run. Hardcoding `true` made `[llm] enforce_air_gap` skip its own
   * exclusion for a LAN daemon. See `base-url-locality.ts`.
   */
  readonly isLocal: boolean;
  readonly serverKey: string;
  private readonly baseUrl: string;
  private readonly modelName: string;
  private readonly contextTokens: number;

  constructor(
    baseUrl = "http://127.0.0.1:11434",
    modelName = "llama3.1",
    contextTokens: number = DEFAULT_LOCAL_CONTEXT_TOKENS,
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.serverKey = this.baseUrl;
    this.modelName = modelName;
    this.contextTokens = contextTokens;
    this.isLocal = isLoopbackBaseUrl(this.baseUrl);
  }

  async isAvailable(): Promise<boolean> {
    try {
      const resp = await fetch(`${this.baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(3000),
      });
      return resp.ok;
    } catch {
      return false;
    }
  }

  async listModels(): Promise<LlmModelInfo[]> {
    const resp = await fetch(`${this.baseUrl}/api/tags`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      throw new Error(`Ollama listModels HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as OllamaTagsResponse;
    if (!Array.isArray(data.models)) return [];
    const out: LlmModelInfo[] = [];
    for (const m of data.models) {
      const parsed = parseOllamaModel(m);
      if (parsed !== undefined) out.push(parsed);
    }
    return out;
  }

  async generate(opts: LlmGenerateOptions): Promise<LlmGenerateResult> {
    return asTransport("ollama", () =>
      opts.stream === true ? this.generateStream(opts) : this.generateBatch(opts),
    );
  }

  private async postGenerate(opts: LlmGenerateOptions, stream: boolean): Promise<Response> {
    const body = {
      model: this.modelName,
      prompt: opts.prompt,
      system: opts.systemPrompt,
      stream,
      think: OLLAMA_THINK,
      options: {
        num_ctx: this.contextTokens,
        num_predict: opts.maxTokens ?? 2048,
        temperature: opts.temperature ?? 0.7,
      },
    };
    const resp = await fetch(`${this.baseUrl}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: callSignal(120_000, opts.signal),
    });
    const label = stream ? "stream" : "generate";
    if (!resp.ok) throw httpFailure(`Ollama ${label} HTTP ${resp.status}`, resp.status);
    return resp;
  }

  private result(text: string, tokensIn: number, tokensOut: number): LlmGenerateResult {
    return {
      text,
      tokensIn,
      tokensOut,
      modelUsed: this.modelName,
      isLocal: this.isLocal,
      provider: "ollama",
    };
  }

  private async generateBatch(opts: LlmGenerateOptions): Promise<LlmGenerateResult> {
    const resp = await this.postGenerate(opts, false);
    const data = (await resp.json()) as OllamaGenerateChunk;
    return this.result(
      typeof data.response === "string" ? data.response : "",
      data.prompt_eval_count ?? 0,
      data.eval_count ?? 0,
    );
  }

  private async generateStream(opts: LlmGenerateOptions): Promise<LlmGenerateResult> {
    const resp = await this.postGenerate(opts, true);

    const reader = resp.body?.getReader();
    if (reader === undefined) throw new Error("No response body");

    const decoder = new TextDecoder();
    const state = { text: "", tokensIn: 0, tokensOut: 0 };
    let buf = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        processStreamLine(line, state, opts.onToken);
      }
    }
    return this.result(state.text, state.tokensIn, state.tokensOut);
  }

  async pullModel(
    modelName: string,
    opts: { signal?: AbortSignal; onProgress?: (p: PullProgressChunk) => void } = {},
  ): Promise<void> {
    const resp = await fetch(`${this.baseUrl}/api/pull`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: modelName, stream: true }),
      signal: opts.signal ?? null,
    });
    if (!resp.ok) throw new Error(`Ollama pullModel HTTP ${resp.status}`);
    const reader = resp.body?.getReader();
    if (reader === undefined) throw new Error("No response body");
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const progress = parseOllamaPullChunk(line.trim());
        if (progress !== null) opts.onProgress?.(progress);
      }
    }
  }

  loadedModels(): Promise<string[]> {
    return ollamaModelsInMemory(this.baseUrl);
  }

  loadModel(modelName: string): Promise<void> {
    return loadOllamaModel(this.baseUrl, modelName, this.contextTokens);
  }

  unloadModel(modelName: string): Promise<void> {
    return unloadOllamaModel(this.baseUrl, modelName);
  }
}

function parseOllamaPullChunk(trimmed: string): PullProgressChunk | null {
  if (trimmed === "") return null;
  try {
    const chunk = JSON.parse(trimmed) as {
      status?: unknown;
      completed?: unknown;
      total?: unknown;
    };
    return {
      status: typeof chunk.status === "string" ? chunk.status : "",
      ...(typeof chunk.completed === "number" && { completedBytes: chunk.completed }),
      ...(typeof chunk.total === "number" && { totalBytes: chunk.total }),
    };
  } catch {
    return null;
  }
}
