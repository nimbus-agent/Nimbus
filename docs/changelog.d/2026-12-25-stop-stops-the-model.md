- **2026-12-25: Stop ends the model call too (gateway only; no schema, invariant or IPC change).**
  What changed: `engine.cancelStream` only stopped the text from being sent. The model kept writing to the end, so
  the next question waited for it, and the whole unseen answer was saved in the session. The stop now closes the
  request to Ollama, llama.cpp, a cloud model or the agent. No other model is tried, no further planned action
  starts, and the stopped turn is not saved in the session, also when the stop arrives while it is being saved.
  Stated bounds: an action already running, or a question already waiting for your approval, is not withdrawn.
  `agent.invoke` (`nimbus ask` in the terminal) has no stop.
  Who must act: nobody.
