- **2026-12-29: a new copy of a function is refused (CI only).**
  What changed: `bun run audit:copied-functions` finds functions that stand word for word in several files of one
  package, apart from types and the names inside them. A new one fails the pull request, with the place of the
  function to import. The 156 groups that were there stand in
  `docs/structure-audit/copied-functions-baseline.json`, which only gets shorter; three more may stay, each with its
  reason. The checks for file size and split folders read the repository through the same helper now.
  Stated bounds: functions under 15 words, methods, and functions that use something of their own file are not
  compared, which is about half of all; two packages are never compared.
  Who must act: nobody.
