- **2026-12-30: a team tool says when its connector did not start.** **What changed:** `nimbus team invoke` and the team
  list reads said `tool not found` when the connector itself could not start; they now say that, and point to the
  gateway's log. **Stated bounds:** the reason itself stays in the log of the gateway that holds the credential. **Who
  must act:** nobody.
