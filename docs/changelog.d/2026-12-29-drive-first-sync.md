- **2026-12-29: The first Google Drive sync gets past its first page.** What changed: with more than 100 files changed in
  the last 30 days, every page after the first failed with "400 - Invalid Value", and the sync never finished. The start
  of the 30 days was worked out again for each page, and Google takes a page token only with the query it was given for.
  All pages now use the same start. An install that is stuck starts the listing again by itself.
  Stated bounds: a page token Google refuses for another reason restarts the listing once; after that the sync fails with
  Google's answer.
  Who must act: nobody.
