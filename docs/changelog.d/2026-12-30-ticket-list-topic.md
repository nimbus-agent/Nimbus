- **2026-12-30: the list of a person's tickets no longer answers a question it did not understand.** **What changed:** with a
  topic or a priority in the question ("about payments", "P1"), `nimbus ask` searches by words instead of listing all the
  tickets of that person; "assigned to me and in progress" is about one person; "Use only Jira" also holds for this list, and
  a source that the question leaves out is not listed. In `nimbus.toml`, `[posture.target.'a#b']` is read as written.
  **Stated bounds:** the list still cannot filter by a topic, a priority or a sprint. **Who must act:** nobody.
