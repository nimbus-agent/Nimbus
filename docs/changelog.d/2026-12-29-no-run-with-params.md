- **2026-12-29: the desktop app no longer offers "Run with params…" for a workflow.**
  What changed: the dialog took a JSON object of values per step and said that they replace the step's parameters. The
  gateway wrote them into the run history and the audit log, but no step ever read them, so the run was the same as with
  Run. The entry is gone until a step can use such values.
  Stated bounds: `workflow.run` still accepts `paramsOverride` and records it; earlier runs keep theirs in the history.
  Who must act: nobody.
