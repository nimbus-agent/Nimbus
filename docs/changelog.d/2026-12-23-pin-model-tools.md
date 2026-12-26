- **2026-12-23: a user-added MCP server cannot change its tools under your model.** Nimbus records the tools of
  a `--model` server at the model's first use (I42). A tool whose description or input schema changes later, or
  that is new, is withheld from the model until you approve it: `nimbus connector writes enable mcp_<id> --door
  model --approve <tool>`. `nimbus connector tools` marks what is withheld. Servers you already use need no
  action; they are recorded at their next use. A server that rewrites its descriptions at every start is withheld
  at every change.
