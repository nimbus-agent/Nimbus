- **2026-12-29: `nimbus index rebody` says for each item type what it cannot improve (#2825).**
  What changed: the "cannot improve" line judged a whole service by its name. Outlook events and Jira alerts, which are
  stored as a preview only, were never named, and FireHydrant was named although its incidents are stored in full. The list
  is now kept per item type (`REBODY_IMPROVABLE_TYPES`, 29 types): a service with no such type is named as a whole
  (`figma`), any other only with the types that stay as they are (`outlook:event`, `jira:alert`, `zoom:meeting`). A test
  reads the connectors' source and fails when the list and the code disagree.
  Stated bounds: the pending counts stay per service. The test cannot resolve the item type in twelve files; it names them,
  so a new one is noticed.
  Who must act: nobody.
