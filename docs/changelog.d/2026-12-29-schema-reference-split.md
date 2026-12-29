- **2026-12-29: the schema reference is an index with one page per topic.** `docs/schema-reference.md` was one file of
  154 KB with a single SQL block of 1,363 lines and no list of tables. **What changed:** the text moved unchanged to twelve
  pages by topic and one page of version notes in `docs/schema/`; the old path stays and now lists every table and every
  version section with its page. Links into its sections lead to the new pages. A test,
  `scripts/structure-audit/doc-folders.test.ts`, fails when a page or a table is missing from the index.
  **Stated bounds:** an old link from outside this repository into one section opens the index at its top. V86 to V90,
  V103, V104 and V117 are still described only in their SQL files.
  **Who must act:** nobody. A new table goes on the page of its topic and into the list of tables.
