- **2026-12-30: `bun run mutation:diff` judges a changed file by its own tests.** **What changed:** the command ran the same
  three test files for every changed file, so a file they do not touch looked untested. It now runs Stryker once per changed
  file with the tests beside it, and names the files that have none instead of mutating them. **Stated bounds:** tests in
  another folder are not found. **Who must act:** nobody; this is a local tool for contributors.
