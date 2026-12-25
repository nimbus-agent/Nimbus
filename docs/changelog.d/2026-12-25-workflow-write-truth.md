- **2026-12-25: a write whose input the connector refused is reported as failed, and a workflow asks for each approval once (gateway and CLI; no schema, invariant or IPC change).**
  What changed: the connector library answers input its schema refuses with a value instead of an error, so a workflow write step with a misspelled field said "done" although nothing had been sent. The dispatcher (`packages/gateway/src/connectors/run-tool-call.ts`) now throws, naming the fields, for every door to a connector. `nimbus workflow run`, `resume` and `import` registered two approval handlers, so one step drew two prompts on one terminal; one handler answers now.
  Stated bounds: the input is checked when the step runs, after its approval, not when the workflow is saved.
  Who must act: nobody.
