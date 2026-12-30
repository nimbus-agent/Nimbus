- **2026-12-30: a colleague's Proton Mail tool never uses the Proton Mail Bridge on your computer (invariants I19,
  I63).** Found by a review of two merged changes. **What changed:** since 12.29.0 a team entry for Proton Mail was
  accepted without its server's address, and the tool then connected to the Bridge on the computer that holds the
  entry; `protonmail.imap_host` is needed again. Without an own address for sending, the server for reading is used,
  also for your own connector (it was always this computer). A value of only spaces counts as missing, and a Bitbucket
  entry needs one complete sign-in: the email with the API token, or the user name with the app password. A program
  that says it is an MCP server only after it was asked for an approval has that question refused at once; it stayed
  open until its time ran out. **Stated bounds:** an entry that names this computer itself as the server still reaches
  its Bridge: that is your own choice. **Who must act:** who shares a Proton Mail entry without its address: add it with
  `nimbus team vault put`.
