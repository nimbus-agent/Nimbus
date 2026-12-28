- **2026-12-27: each sample pull request of `nimbus demo` has its own number (gateway; no schema, IPC or invariant change).**
  What changed: the 36 background pull requests of the sample data all carried the number 336 in their metadata, and their reviews pointed at pull request 336, because the number was read after the loop that counts had ended. A brief showed "#336" beside another pull request's title, and the graph tied every review to one pull request.
  Who must act: nobody. The next `nimbus demo` builds the sample data again.
