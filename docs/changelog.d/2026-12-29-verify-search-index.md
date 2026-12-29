- **2026-12-29: `nimbus db verify` finds a search index that lost entries.** What changed: the check only looked at the
  index by itself, so an empty one passed, and `nimbus db repair` had nothing to do. It is now compared with the stored
  items, and the repair builds it again.
  Stated bounds: the check takes longer on a large index.
  Who must act: nobody.
