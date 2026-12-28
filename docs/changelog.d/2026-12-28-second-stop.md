- **2026-12-28: removing an MCP server waits until its program has ended.**
  What changed: when the program of a connector was already being stopped, a second stop returned at once, so removing an MCP server could delete its folder while the program still ran. The second stop now waits for the first. The command reference also says what a peer receives from `nimbus team query`: the title and at most the first 280 characters of the text; it said that no text is sent.
  Who must act: nobody.
