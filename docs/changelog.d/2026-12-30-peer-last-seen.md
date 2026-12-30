- **2026-12-30: the status page shows which paired computers were in contact.** **What changed:** `nimbus_peer_reachable` on
  `/metrics` and "peers reachable" in the admin console were always 0, because nothing wrote the time of the last contact. Each
  completed session writes it now, in both directions, at most once a minute for each computer. "Reachable" means a session in
  the last 15 minutes. **Stated bounds:** Nimbus does not test the connection itself, so 0 can also mean that nobody asked
  anything; pairing alone does not count. **Who must act:** nobody; an alert that you built on this metric starts to work.
