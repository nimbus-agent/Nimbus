- **2026-12-30: `nimbus impact <package>` lists the folders that depend on a package.** **What changed:** no step looked for a
  package, so the answer was "nothing is recorded" or was about a function with a similar name; and when two folders used the
  same version, only the one synced last kept its link. Both are fixed, and all versions of a package are covered. The sync
  now also logs a warning when a folder has more than 80 `package.json` files, because the rest are not read. **Stated bounds:**
  a lost link comes back at the next filesystem sync; a dependency that was removed from `package.json` can still be listed.
  **Who must act:** nobody.
