- **2026-12-30: small repairs to answers about dates and to the live sync line.** Found by a review after the merge.
  What changed: "since last Tuesday", asked on a Tuesday, means a week ago and not today. "Issues resolved last week" no
  longer counts the ones that are still open as lacking a time. An item from a source whose clock runs a little ahead is
  listed, and a stored time that cannot be one is said to be missing. `nimbus connector sync` gives the prompt back at
  once after a short sync or Ctrl+C, and holds no more memory the longer it watches. A sync that starts after an aborted
  one no longer says that it waits when it does not.
  Stated bounds: a FireHydrant incident without a time of resolution counts as still open.
  Who must act: nobody.
