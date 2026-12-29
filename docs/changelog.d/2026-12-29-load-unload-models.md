- **2026-12-29: "Load", "Unload" and "Pull new model" in the desktop app work.**
  What changed: the model page's "Load" and "Unload" said that a model was loaded or unloaded, and did nothing. For a
  model in Ollama they now do it: a load is done when the model is ready, an unload when Ollama no longer lists the
  model as in memory. A refusal is shown with Ollama's own reason, for example too little memory. The page shows which
  models are in memory when it opens, so a model that a question loaded can be unloaded too. For llama.cpp and cloud
  models it says that this is not possible from there, and the gateway refuses the call.
  Since 12.17.0 a default install listed every Ollama model twice and refused every pull as "registered on 2 distinct
  endpoints": its two built-in routes on one Ollama counted as two servers. They count as one now.
  Stated bounds: a model that Ollama is writing an answer with leaves memory only when that answer is done, and the page
  says so. Ollama also puts a model out by itself after some minutes without use; the page reads the list when it opens
  and after a load, so it can be behind. With two different Ollama servers the page cannot say which one it means, and
  shows the refusal. These calls send a model's name and no prompt, so the egress ledger has no row for them, also when
  the Ollama runs on another machine.
  Who must act: nobody.
