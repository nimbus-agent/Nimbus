- **2026-12-23: a measured score for search quality.** `bun run bench:search-quality` runs 50 questions with
  known answers over the `nimbus demo` data with the real embedding model, and prints one score (MRR@10) with
  the keyword half, the embedding half and both together. First reading: 0.760. The keyword half answered 16 of
  50, because it needs every word of the query to match, so it finds nothing for a whole sentence. For
  developers only: nothing in the app changes, and it does not run in CI.
