- **2026-12-23: search understands whole sentences better.** The keyword half of semantic search needed every
  word of a query to be in one item, so it found nothing for most full questions. Items that hold some of the
  words now count too, for a sixth of a full match. On 50 known-answer questions the score (MRR@10) went from
  0.760 to 0.810 over the demo data, and from 0.678 to 0.732 with 3,454 real commits mixed in. Keyword-only search
  still needs every word.
