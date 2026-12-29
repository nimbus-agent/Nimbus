- **2026-12-29: the desktop's form for a new watcher offers only the relation a watcher can fire with.**
  What changed: a watcher can be narrowed to items that have a relation to something. The form listed `owned_by`,
  `upstream_of` and `downstream_of`, but no alert, incident or deployment ever has a link that the last two look for, so
  a watcher made with one of them never fired. The form now offers `owned_by` alone. A test derives the list from what
  the graph holds for the three things a watcher looks at, so it goes red when a new link makes another relation useful.
  Stated bounds: `watcher.create` still accepts the two, so a stored watcher keeps loading; it still never fires.
  `owned_by` holds for incidents only: an alert and a deployment have no person in the index.
  Who must act: whoever has a watcher with `upstream_of` or `downstream_of` can delete it: it never fired.
