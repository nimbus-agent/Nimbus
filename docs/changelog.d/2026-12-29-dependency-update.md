- **2026-12-29: the libraries Nimbus is built from are up to date (npm packages, Rust crates, TypeScript 7.1).**
  What changed: every npm package and Rust crate moved to its newest usable version, and only to third-party versions
  at least three days old. In the agent library (`@mastra/core` 1.91), queued tool calls no longer run after an answer
  was stopped, and one refused MCP call no longer aborts the others or is sent twice. `undici` 8.14.1 fixes thirteen
  vulnerabilities; libraries inside Nimbus use it, Nimbus's own requests do not. The new mail library (`imapflow` 2.15)
  would tell the mail server which operating system the computer runs, and Nimbus turns that off. The desktop app is on
  Tauri 2.13. The property tests moved to fast-check 5, which checks asynchronously: all 22 now wait for the result.
  Stated bounds: held back, with the reason in `docs/CONTRIBUTING.md`: TypeScript 7 for the documentation site and for
  our own code-reading scripts, msw 3, satteri 0.12, and crates that need a newer Rust. `bun audit` still lists three
  moderate advisories and one low one, all in development tools.
  Who must act: nobody.
