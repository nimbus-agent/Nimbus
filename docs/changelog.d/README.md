# Changelog entries

Each pull request adds its changelog entry here, as a file of its own, instead of editing
`docs/CHANGELOG.md`. Two open pull requests then never change the same line. After each release the
release bot opens a pull request that moves the entries into `docs/CHANGELOG.md`.

Name the file `<YYYY-MM-DD>-<topic>.md`, with the topic in lower case and dashes. Its text is one
bullet that starts with the same date:

```markdown
- **2026-12-23: one line that says what was delivered (what it touched: schema, invariants, IPC).**
  What changed: …
  Stated bounds: …
  Who must act: nobody.
```

- Indent every line after the first by two spaces, and leave no empty lines.
- Put paths in backticks. Only full `https://` links work, because the text moves to another folder.

`bun run audit:changelog` checks the files. It is part of `bun run preflight:fast` and runs on every
pull request.
