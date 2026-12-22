export const _realFetch = globalThis.fetch;

export const FAKE_TAGS_RESPONSE = {
  models: [
    {
      name: "llama3.2:latest",
      details: { parameter_size: "3.2B", quantization_level: "Q4_K_M" },
      size: 2_000_000_000,
    },
    {
      name: "llama3.1:8b",
      details: { parameter_size: "8B", quantization_level: "Q8_0" },
      size: 8_500_000_000,
    },
  ],
};

export const FAKE_GENERATE_RESPONSE = {
  response: "Hello from Ollama",
  prompt_eval_count: 12,
  eval_count: 5,
  done: true,
};
