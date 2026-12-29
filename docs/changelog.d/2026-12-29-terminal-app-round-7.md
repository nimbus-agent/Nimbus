- **2026-12-29: The terminal app says when an answer was lost, and the simple prompt answers once.**
  What changed: when the gateway stops in the middle of an answer, `nimbus tui` now says that the answer was stopped; before, the text just ended. `nimbus repl`, which `nimbus tui` also uses in a very low window, printed each streamed answer twice and now prints it once. Text between single underscores, such as the "Status in the index" line, is shown in italics instead of with the underscores. `nimbus share inbox` names the kind of each share; it said `undefined`.
  Who must act: nobody.
