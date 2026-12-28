- **2026-12-28: a watcher for one person's incidents fires (`automation/graph-predicate.ts`, `watcher-engine.ts`).**
  What changed: a watcher can be limited to items that belong to a person (`owned_by`), but no such watcher ever fired:
  it looked the item up by the id it has at its service, and it did not know that an incident is assigned to somebody.
  Now it fires for the incidents assigned to that person, also when many others arrive at the same time, and also after
  that person was merged with another. The count in the desktop app's form covers the last 30 days and only what the
  watcher looks at; it used to count everything since 1970. `watcher.validateCondition` takes an optional
  `conditionType` for that. The guide's example named a person in a way that exists nowhere; it is corrected.
  Stated bounds: only incidents have such a person in the index, alerts and deployments do not. The relations
  `upstream_of` and `downstream_of` still match nothing for the three things a watcher can look at, and their
  descriptions say so.
  Who must act: whoever has a watcher with a person that is not an id of `nimbus people search`: delete it and create it
  again.
