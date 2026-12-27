- **2026-12-26: removing one Google or Microsoft connector signs out that one only, and it stays signed out (gateway; no schema, invariant or IPC change).**
  What changed: `connector remove` deleted every key of the provider when none of its connectors had
  indexed anything yet, so removing Google Calendar signed Gmail out. In the other case it left the
  sign-in in the Vault, so a removed connector could sync again after a gateway restart. Now the
  provider's other connectors stay signed in and the removed one does not come back until a new
  `connector auth`. Google: a kept connector that used the shared `google.oauth` gets its own copy,
  then the shared key goes. Microsoft: all connectors use `microsoft.oauth`, so each one's own key now
  says whether it is connected, and the gateway no longer copies the shared key to missing own keys
  at each start. Copies are written before the first delete. After a failure the removal takes its own
  changes back and leaves a sign-in made meanwhile; when that fails too, the next gateway start
  finishes the removal. A token refresh that is under way does not write a deleted key again. The last removal
  leaves no key of the provider. When a saved sign-in cannot be read for the moment, the removal
  stops and the next gateway start finishes it.
  Stated bounds: a sign-in with custom `--scopes` that covers several Google connectors still serves
  them all through the shared key, a removed one included. An installation with only
  `microsoft.oauth` and no own keys treats all three Microsoft connectors as connected until the
  first sign-in or removal; after a sign-in to one, the others need their own.
  Who must act: only an owner of such a Microsoft installation, and one whose connector was signed
  out by the old removal: one `nimbus connector auth` for each connector that is not connected.
