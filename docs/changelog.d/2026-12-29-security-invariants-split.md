- **2026-12-29: the security invariants are an index with one page per invariant.** `docs/SECURITY-INVARIANTS.md` was one
  file of 1.26 MB. **What changed:** each invariant has its own page in
  `docs/security-invariants/`, named like its test, and a static rule that belongs to no invariant has one too. The text
  moved unchanged, apart from a few words that pointed to "this file" or to a section now on another page. The old path
  stays and lists every page, so a mention such as "I35 in the security invariants" still leads there. The checks that
  compare this document with the code read the index and its pages together. They now also fail when a page is missing or
  not listed, when a page has the number of another invariant, and when the page of I13 leaves out a write route.
  **Stated bounds:** an old link from outside this repository into one section opens the index at its top. Two pages stay
  over 100 KB (I53 and I29).
  **Who must act:** nobody who uses Nimbus. A contributor who adds an invariant adds a page and its row in the index.
