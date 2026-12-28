- **2026-12-28: `nimbus db compact` gives the empty space in the database back to the disk.**
  What changed: a new command, for a stopped Gateway. It writes `nimbus.db` anew without its empty pages, compares the text search index with the items, and says the size before and after. It refuses while a Gateway runs or when the disk has too little free space.
  Who must act: nobody.
