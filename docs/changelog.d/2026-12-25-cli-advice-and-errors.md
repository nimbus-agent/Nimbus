- **2026-12-25: `ask` says how to bring your own local model back, and several commands say what went wrong in words (no schema, invariant or IPC change).**
  With Ollama stopped, or `llm.local_model` naming a model that is not pulled, `ask` told the owner
  to install Ollama and pull `llama3.1`; it now says to start Ollama, or to pull the model that is
  configured. `nimbus init` no longer preselects Yes for a connector that needs an OAuth client ID,
  and shows the steps to get one on separate lines. `nimbus run`, `workflow save` and `data import`
  name a missing file, `data import` says when a file is not a backup, and `workflow delete` fails
  for a name that does not exist instead of printing `{"ok": false}`. `ask --help` and
  `search --help` list their flags; `init --help` and `mcp-server --help` print their full text.
  `catchup` leaves out import records, `doctor` no longer checks the Bun inside a released binary,
  and the MCP tool `getConnectorStatus` leaves out connectors nobody set up.
