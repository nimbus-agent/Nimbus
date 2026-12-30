- **2026-12-30: an agent connected through the MCP server cannot approve its own request (invariant I63).** **What
  changed:** the gateway asks for an approval on the connection that wants the action, and did not check who answers. A
  program that said it is an MCP server could remove a connector and answer the question itself, or pause one without a
  question. Such a connection is now never asked, cannot answer, and may call only what the Nimbus MCP server uses.
  **Stated bounds:** what a program says about itself is believed, so one that says it is the CLI, the desktop app or an
  editor can still approve its own request; it runs with your rights and could read Nimbus's files anyway. A program
  that says nothing can still answer, and the gateway's log says so. **Who must act:** authors of an own program that
  answers approval questions over the local connection: declare its kind (`session.declareKind`, or `kind` in
  `@nimbus-dev/client`), because a later release refuses the answer without it.
