- **2026-12-28: the search vectors no longer spread over mostly empty blocks.**
  What changed: once a day, when it has nothing else to do, the embedding worker moves the vectors of `vec_items_384` that sit in mostly empty blocks together, 50 at a time. A search reads every block, so it gets faster on an index that has been in use for long. The freed space is used again by the database; the file itself does not shrink. It covers the local embedder only.
  Who must act: nobody.
