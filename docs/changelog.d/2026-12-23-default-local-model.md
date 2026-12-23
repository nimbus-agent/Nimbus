- **2026-12-23: the default Ollama model is `llama3.1`, which can answer questions (no schema change, no HITL type, no new IPC method).**
  What changed: with no `[llm] local_model` set, `nimbus ask` uses `llama3.1` (8B). The old default, `llama3.2` (3.2B), is under Nimbus's own `min_reasoning_params` of 7, so it could never answer a question.
  Also: while no `local_model` is set, `llama3.2` stays as the second local choice. It keeps doing small tasks such as sorting a question or writing a summary for anyone who pulled only that model, so those prompts do not move to a hosted vendor.
  Stated bounds: `nimbus ask` may then add a note that `llama3.1` is not pulled. The model is a larger download and needs more memory than `llama3.2`. Not run against a real Ollama.
  Who must act: nobody. For local answers, run `ollama pull llama3.1`.
