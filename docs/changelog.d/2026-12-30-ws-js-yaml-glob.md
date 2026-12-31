- **2026-12-30: ws, js-yaml and glob are raised past new security notices (dependency security fix).**
  `ws` goes to 8.23.4 and 7.5.16 (two notices about a crash or full memory from hostile frames) and `js-yaml` 3 to
  3.15.3, all three within the ranges already allowed. `glob`, which only the coverage tool brings in, is overridden to
  15.0.17, because no repaired version 10 exists. That also ends the accepted exception for the older `glob` notice, so
  three exceptions are left in `scripts/structure-audit/accepted-advisories.ts`.
  **Stated bounds:** the coverage tool asks for `glob` 10 and is given 15; it lists the same files with it.
