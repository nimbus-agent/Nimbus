- **2026-12-26: removing one Google or Microsoft connector keeps the others signed in (gateway; no schema, invariant or IPC change).**
  What changed: `connector remove` deleted every key of the provider when none of its connectors had
  indexed anything yet, so removing Google Calendar signed Gmail out. It now deletes the removed
  connector's own key, also when the others have items (it used to stay in the Vault then), and the
  shared key only when no other connector of the provider is signed in or has items. A failure
  partway puts back every key of the provider, Microsoft's too. When the removed Microsoft connector
  signed in last, the shared key held its token; a kept connector's own sign-in now takes its place.
  Stated bounds: while another connector is in use the shared key stays, so a removed connector
  finds it and may try to sync again after the next gateway start, as before. A Microsoft key that records no
  scopes is not counted as a sign-in.
  Who must act: nobody. A connector that was signed out this way needs one new sign-in.
