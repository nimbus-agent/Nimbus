- **2026-12-23: Python and Go code in the local index, and up to 2,000 code files per folder.** A folder with
  `code_index = true` now also indexes the public functions, classes, types, methods and constants of Python
  and Go files, so `nimbus why`, `nimbus impact`, search and the secret scan cover them. A Go method is stored
  as `Type.Method`, and its own name finds it. The limit per folder goes from 120 files (200 for imports) to
  2,000 for both; the new `code_max_files` key sets it, up to 5,000. In a git repository at most 300 changed
  files that declare something are indexed per sync, so a first index of 2,000 files takes about an hour. Installed packages and
  vendored Go code are always skipped. No schema change; nothing for a user to do.
