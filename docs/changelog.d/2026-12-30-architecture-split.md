- **2026-12-30: the architecture document is an index with one page per subsystem.** `docs/architecture.md` was one file of
  1.09 MB, and its section on the engine alone had about 80 sub-sections and 457 KB. **What changed:** the text moved to 33
  pages in `docs/architecture/`, unchanged apart from a few words that pointed to "this file" or to a section now on
  another page. The old path stays: it keeps the reading guide, the overview, the dependency rules and the data flow, and
  lists every page with its sections. Links into its sections lead to the new pages, and the sections this dated log links
  to keep their old addresses in the index; a test holds that for every document split this way. The check of version
  numbers and ranges reads the index and its pages together.
  **Stated bounds:** any other old link from outside this repository into one section opens the index at its top.
  **Who must act:** nobody who uses Nimbus. A contributor describes a subsystem on its page.
