- **2026-12-30: Outlook also reads Sent and Archive.** **What changed:** beside the inbox, `outlook` indexes the mail in the
  Sent and Archive folders, so a mail that is archived stays findable. The next sync starts both; the inbox and the calendar go
  on where they were. A folder that cannot be read never stops the inbox. When Microsoft no longer knows where the last sync
  stopped, the folder is read again from its start; before, the mail sync failed from then on. The owner's own Outlook
  addresses are recorded, so the mail they sent does not count as a customer's. **Stated bounds:** Junk, Deleted, Drafts and
  the owner's own folders are not read; mail is found by subject and text, not by recipient; after an expired place, a mail
  that was deleted in between stays in the index; the first sync takes longer and the index grows by the mail in both folders.
  **Who must act:** nobody, the permission given at sign-in covers both folders.
