- **2026-12-29: `nimbus ask` finds a ticket by its key.**
  What changed: found while comparing local models. The word search reads titles and texts, and the key of a Jira or
  Linear ticket is in neither, so "Who works on SHOP-20?" gave the model only the items that mention SHOP-20, and it
  answered from those. An item that a question names (`SHOP-20`, `acme/shop#91`, `group/app!7`) is now read by its id
  and is the first item the model gets (`engine/run-ask/named-items.ts`).
  The stored status and the warning about hostile text under an answer now also appear when a model writes the key with
  a typographic hyphen, as gpt-oss:20b does; both lines were missing then.
  Stated bounds: up to eight names a question; a key at the end of a web address counts, a number alone (`#91`) does
  not; not for a question about an earlier moment (`--at`). Nimbus still does not store who a Jira ticket is assigned to.
  Who must act: nobody.
