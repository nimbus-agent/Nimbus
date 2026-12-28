# Models

Which local or remote model answers, how to choose one, and where its settings are. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## `nimbus llm status`

Show every LLM route registered with the Gateway — a `(provider, model)` pair, e.g.
`ollama/qwen3:8b` — and that route's own live availability. One provider vendor (e.g.
`ollama`, backed by a single daemon) can register several routes at once via
`[llm.local.<name>]`; each is listed and probed independently, so a shared daemon
missing one of its two configured models shows only that route as unavailable.

```text
nimbus llm status [--json]
```

With no `[llm.local.<name>]` entry the Gateway also tries a llama.cpp server on
`http://127.0.0.1:8080`. That route is used and listed when a server answers there, or when
`llamacpp_server_path`, `route_priority` or `[llm.tasks]` names it; otherwise it is left out.

**Output columns:**

| Column    | Description |
|-----------|-------------|
| Route     | The route id, `"<providerId>/<modelName>"` |
| Provider  | The provider vendor id, e.g. `ollama`, `llamacpp` |
| Model     | The model name this route registers |
| Local     | Whether the route's provider runs on this machine (`provider.isLocal`) |
| Available | Whether this specific route is reachable right now |
| Context   | The route's configured context window, or `—` when not reported |

**Available column detail:** `yes`, or one of two distinguishable failure reasons —
`no (provider unreachable)` when the daemon itself did not respond, or
`no (model not pulled)` when the daemon is up but this route's specific model is not
among the models it reports. These are deliberately kept apart (`provider_unreachable`
vs. `model_absent`) because the fix differs: start the daemon vs. pull the model. An
unrecognised reason string degrades to `no (<reason>)` rather than a fixed label, so a
future reason value is still legible.

There is no per-task-type decision or `Reason` column any more, and no
`falls back to …` text — every route is listed on equal footing with its own
availability; which one `generate()` would actually pick for a given task is a
function of `[llm].prefer_local`, `[llm].route_priority`, and the reasoning
capability floor, not something this command renders per row.

**Flags:**

| Flag     | Description |
|----------|-------------|
| `--json` | Emit machine-readable JSON instead of the table |

Each column is as wide as its longest value plus a two-space gap, so a long route id such as `ollama/llama3.2:latest` never pushes the later columns out of line.

**Example — table:**

```text
Route                 Provider  Model               Local  Available                 Context
------------------------------------------------------------------------------------------------
ollama/qwen3:8b       ollama    qwen3:8b            yes    yes                       8192
ollama/gemma3:12b     ollama    gemma3:12b          yes    no (model not pulled)     —
llamacpp/model.gguf   llamacpp  model.gguf          yes    no (provider unreachable) —
```

**Example — JSON:**

```json
[
  {
    "routeId": "ollama/qwen3:8b",
    "providerId": "ollama",
    "modelName": "qwen3:8b",
    "isLocal": true,
    "available": true,
    "reason": "ok",
    "contextWindow": 8192
  },
  {
    "routeId": "ollama/gemma3:12b",
    "providerId": "ollama",
    "modelName": "gemma3:12b",
    "isLocal": true,
    "available": false,
    "reason": "model_absent"
  }
]
```

The JSON form is the gateway's `routes` array emitted verbatim — a route with no
reported `contextWindow` simply omits the key (never a fabricated `null` or `0`),
which is why the table above renders `—` for it instead of a number.

## `nimbus llm use`

Pin a task type (`classification`, `reasoning`, `summarisation`, or `agent_step`) to a
specific registered route, so that task always tries this route FIRST — ahead of
`[llm].route_priority` and the `prefer_local` ordering alike.

```text
nimbus llm use <task> <routeId>
```

Run `nimbus llm status` first to see the exact route ids this build has registered
(`"<providerId>/<modelName>"`, e.g. `ollama/llama3.2:latest`).

Both the task type and the route id are validated against what is CURRENTLY
registered before anything is written — fail-closed, unlike a stale pin at read time
(which degrades to normal ordering rather than an outage). An unknown task name or an
unregistered route id is refused with a message listing the valid options, and nothing
is persisted.

This command writes `<task> = "<routeId>"` under `[llm.tasks]` in `nimbus.toml` — the
same table a human can hand-edit directly, and the same one `nimbus llm status`'s
routing and boot both read (`config/nimbus-toml.ts`'s `parseNimbusTomlLlmSection`).
Both forms end up agreeing because there is exactly one table, never a second
database-backed store shadowing it. (`nimbus config set` is not that second form here
— it targets a single flat `section.key` pair and does not address a nested table
header like `[llm.tasks]`.) The pin also takes effect on the running Gateway
immediately, with no restart required, in addition to persisting for the next one.

**Example:**

```bash
nimbus llm use classification ollama/llama3.2:latest
```

```text
Pinned "classification" to "ollama/llama3.2:latest" in [llm.tasks].
Applied immediately — no restart needed — and persisted for the next one.
```
