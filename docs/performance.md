# Performance

Nimbus maintains a local SQLite metadata index. Searching across 50,000 indexed items across five services takes under 100 ms — faster than opening a new browser tab.

| Operation | Nimbus (local index) | Typical SaaS |
|---|---|---|
| Search across all services | ~20–80 ms | 1,500–4,000 ms |
| List recent files from 3 services | ~5 ms | 3× API round trips |
| Semantic recall (embeddings) | ~50–200 ms | Remote embed + search |
| Gateway cold start | ~80 ms | Always-on cloud |

*Measured on a mid-range laptop; 50k item index across 5 connected services.*

These numbers will be replaced with CI-published benchmark output in a future sub-project. Until then they reflect manual measurements on the v0.1.0 build.
