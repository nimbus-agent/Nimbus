- **2026-12-27: each Microsoft connector uses the sign-in that was made for it (gateway; no schema, invariant or IPC change).**
  What changed: OneDrive, Outlook and Teams all took their token from `microsoft.oauth`, so the last
  sign-in replaced the others' token with one that lacked their permissions, and copies that earlier
  versions made let a connector that was never signed in to count as signed in and fail. A sign-in
  now saves to the connector's own key and no longer writes `microsoft.oauth`; before it saves, each
  other connector that used the shared token gets its own copy. Sync, the connector processes, the
  Teams bot and the media pass each ask for their connector's token, and one that cannot get a token
  no longer stops the other two from starting.
  What a user sees: Outlook and Teams that were never signed in to are now shown as not configured
  instead of failing. OneDrive goes on.
  Stated bounds: a sign-in that records no permissions cannot be judged and is used as before. The
  Teams bot's optional user lookup gets no token from a OneDrive or Outlook sign-in any more. An
  older version started after a new sign-in does not find it under the shared key and asks again.
  If a new sign-in fails while the copies are made or it is saved, the connector being signed in to
  reads as not signed in until that sign-in is tried again; the others go on, and the new try makes
  the copies that are missing.
  On macOS a sign-in also deletes a `microsoft.oauth` that another build stored and this one cannot
  read, which would otherwise be reported for good.
  Who must act: nobody whose connector works.
