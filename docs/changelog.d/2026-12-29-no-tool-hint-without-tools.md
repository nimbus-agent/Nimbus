- **2026-12-29: `nimbus ask` with a local model no longer answers with the text of a tool call.** A question about relations or
  incidents, which any question with the word "page" counted as, told the model to call a tool. The local path has no
  tools, so qwen3:14b sometimes wrote `<tool_call …>` as its whole answer. The instruction now goes only to a model that
  has tools, and the DevOps agent's description no longer names one to a local model.
  Stated bounds: a model can still write a tool call of its own accord; nothing filters it out.
  Who must act: nobody.
