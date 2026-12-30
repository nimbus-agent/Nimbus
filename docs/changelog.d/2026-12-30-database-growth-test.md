- **2026-12-30: a test that syncing the same items again does not make the database grow.** **What changed:** 200 made-up
  items go through the real write path twelve times, with a new and longer or shorter text each time; the space in use
  must stay where it was after the first rounds. With the rule that deletes old vectors taken out, the test fails.
  **Stated bounds:** it checks the items, their text search and their vectors, not the logs, which have their own
  clean-up and tests; no test measures the gateway's processor use. **Who must act:** nobody.
