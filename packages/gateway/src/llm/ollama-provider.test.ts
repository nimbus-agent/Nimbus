import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { OllamaProvider } from "./ollama-provider.ts";
import {
  _realFetch,
  FAKE_GENERATE_RESPONSE,
  FAKE_TAGS_RESPONSE,
} from "./testing/ollama-provider.test-helpers.ts";

describe("OllamaProvider", () => {
  let fetchMock: ReturnType<typeof mock>;

  beforeEach(() => {
    fetchMock = mock(async (url: string, _opts?: RequestInit) => {
      if (url.endsWith("/api/tags")) {
        return new Response(JSON.stringify(FAKE_TAGS_RESPONSE), { status: 200 });
      }
      if (url.endsWith("/api/generate")) {
        return new Response(JSON.stringify(FAKE_GENERATE_RESPONSE), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = _realFetch;
  });

  test("providerId is 'ollama'", () => {
    expect(new OllamaProvider().providerId).toBe("ollama");
  });

  test("isAvailable returns true when /api/tags responds 200", async () => {
    const p = new OllamaProvider("http://127.0.0.1:11434");
    expect(await p.isAvailable()).toBe(true);
  });

  test("isAvailable returns false on network error", async () => {
    globalThis.fetch = mock(async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    const p = new OllamaProvider("http://127.0.0.1:11434");
    expect(await p.isAvailable()).toBe(false);
  });

  test("listModels parses model list correctly", async () => {
    const p = new OllamaProvider("http://127.0.0.1:11434");
    const models = await p.listModels();
    expect(models).toHaveLength(2);
    expect(models[0]?.modelName).toBe("llama3.2:latest");
    expect(models[0]?.provider).toBe("ollama");
    expect(models[0]?.quantization).toBe("Q4_K_M");
    expect(models[1]?.modelName).toBe("llama3.1:8b");
  });

  test("generate returns result with correct metadata", async () => {
    const p = new OllamaProvider("http://127.0.0.1:11434");
    const result = await p.generate({
      task: "agent_step",
      prompt: "Say hello",
      maxTokens: 128,
    });
    expect(result.text).toBe("Hello from Ollama");
    expect(result.isLocal).toBe(true);
    expect(result.provider).toBe("ollama");
    expect(result.tokensIn).toBe(12);
    expect(result.tokensOut).toBe(5);
  });

  test("generate uses the configured local model name", async () => {
    const p = new OllamaProvider("http://127.0.0.1:11434", "llama3.2");
    await p.generate({ task: "classification", prompt: "classify this" });
    const calls = fetchMock.mock.calls as Array<[string, RequestInit]>;
    const generateCall = calls.find(([url]) => url.endsWith("/api/generate"));
    expect(generateCall).toBeDefined();
    const body = JSON.parse(generateCall?.[1].body as string) as { model: string };
    expect(body.model).toBe("llama3.2");
  });

  test("generate with stream calls onToken for each token", async () => {
    const chunks = [
      { response: "Hello", done: false },
      { response: " world", done: false },
      { response: "", done: true, prompt_eval_count: 5, eval_count: 2 },
    ];
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(`${JSON.stringify(chunk)}\n`));
        }
        controller.close();
      },
    });
    globalThis.fetch = mock(
      async () => new Response(stream, { status: 200 }),
    ) as unknown as typeof fetch;

    const tokens: string[] = [];
    const p = new OllamaProvider("http://127.0.0.1:11434", "llama3.2");
    const result = await p.generate({
      task: "agent_step",
      prompt: "say hello",
      stream: true,
      onToken: (t) => tokens.push(t),
    });
    expect(tokens).toEqual(["Hello", " world"]);
    expect(result.text).toBe("Hello world");
    expect(result.tokensOut).toBe(2);
  });

  // --- New tests for uncovered branches ---

  test("constructor strips trailing slash from baseUrl", () => {
    const p = new OllamaProvider("http://127.0.0.1:11434/", "llama3.2");
    // If trailing slash were preserved, URL would be malformed; verify generate still calls clean URL
    // We can verify by checking that fetch is called without double-slash
    const calls: string[] = [];
    globalThis.fetch = mock(async (url: string) => {
      calls.push(url);
      return new Response(JSON.stringify(FAKE_GENERATE_RESPONSE), { status: 200 });
    }) as unknown as typeof fetch;
    return p.generate({ task: "agent_step", prompt: "hi" }).then(() => {
      expect(calls[0]).toBe("http://127.0.0.1:11434/api/generate");
    });
  });

  test("isAvailable returns false when resp.ok is false (non-2xx)", async () => {
    globalThis.fetch = mock(async () => {
      return new Response("Service Unavailable", { status: 503 });
    }) as unknown as typeof fetch;
    const p = new OllamaProvider("http://127.0.0.1:11434");
    expect(await p.isAvailable()).toBe(false);
  });

  test("listModels throws on HTTP error", async () => {
    globalThis.fetch = mock(async () => {
      return new Response("Internal Server Error", { status: 500 });
    }) as unknown as typeof fetch;
    const p = new OllamaProvider("http://127.0.0.1:11434");
    await expect(p.listModels()).rejects.toThrow("Ollama listModels HTTP 500");
  });

  test("listModels returns [] when data.models is not an array", async () => {
    globalThis.fetch = mock(async () => {
      return new Response(JSON.stringify({ models: null }), { status: 200 });
    }) as unknown as typeof fetch;
    const p = new OllamaProvider("http://127.0.0.1:11434");
    const result = await p.listModels();
    expect(result).toEqual([]);
  });

  test("listModels skips models with missing/empty name", async () => {
    globalThis.fetch = mock(async () => {
      return new Response(
        JSON.stringify({
          models: [
            { name: null, details: { parameter_size: "3B" }, size: 1000 },
            { name: "", details: { parameter_size: "3B" }, size: 1000 },
            { name: "valid:latest", details: {}, size: 500_000_000 },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const p = new OllamaProvider("http://127.0.0.1:11434");
    const models = await p.listModels();
    // Only the valid model should appear
    expect(models).toHaveLength(1);
    expect(models[0]?.modelName).toBe("valid:latest");
  });

  test("listModels handles models without parameter_size or size (no parameterCount/vramEstimateMb)", async () => {
    globalThis.fetch = mock(async () => {
      return new Response(
        JSON.stringify({
          models: [{ name: "bare:model", details: {}, size: undefined }],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const p = new OllamaProvider("http://127.0.0.1:11434");
    const models = await p.listModels();
    expect(models).toHaveLength(1);
    expect(models[0]?.parameterCount).toBeUndefined();
    expect(models[0]?.vramEstimateMb).toBeUndefined();
  });

  test("listModels handles model with non-string quantization_level", async () => {
    globalThis.fetch = mock(async () => {
      return new Response(
        JSON.stringify({
          models: [
            {
              name: "model:q",
              details: { parameter_size: "7B", quantization_level: 42 },
              size: 1_000_000_000,
            },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const p = new OllamaProvider("http://127.0.0.1:11434");
    const models = await p.listModels();
    expect(models).toHaveLength(1);
    // quantization_level is a number, not string → no quantization field
    expect(models[0]?.quantization).toBeUndefined();
  });

  test("listModels handles model with non-matching parameter_size pattern (e.g. '3.2GB')", async () => {
    globalThis.fetch = mock(async () => {
      return new Response(
        JSON.stringify({
          models: [
            {
              name: "model:gb",
              details: { parameter_size: "3.2GB", quantization_level: "Q4" },
              size: 1_000_000,
            },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const p = new OllamaProvider("http://127.0.0.1:11434");
    const models = await p.listModels();
    expect(models).toHaveLength(1);
    // "3.2GB" doesn't match /^([\d.]+)B$/i → no parameterCount
    expect(models[0]?.parameterCount).toBeUndefined();
  });

  test("listModels handles model with non-finite size (Infinity → vramEstimateMb undefined)", async () => {
    // parseVramMb returns undefined for non-finite numbers
    globalThis.fetch = mock(async () => {
      return new Response(
        JSON.stringify({
          models: [{ name: "model:inf", details: {}, size: null }],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const p = new OllamaProvider("http://127.0.0.1:11434");
    const models = await p.listModels();
    expect(models).toHaveLength(1);
    expect(models[0]?.vramEstimateMb).toBeUndefined();
  });
});
