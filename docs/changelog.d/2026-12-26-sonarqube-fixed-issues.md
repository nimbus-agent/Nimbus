- **2026-12-26: a fixed SonarQube issue no longer stays open in Nimbus (gateway; no schema, invariant or IPC change).**
  What changed: Nimbus asked SonarQube only for open bugs and code smells, so a stored one that was
  fixed stayed "open" for ever. After a complete read of a project's issues, the stored open ones that
  were not in it are removed; so are open hotspots, and the open rows of a project that is gone.
  Resolved vulnerabilities and reviewed hotspots stay. A failed issues request now fails the sync.
  A project key that holds a colon (`com.acme:service`) is no longer cut at it, in the project or the
  file path. Bounds: 100 projects, and 2,000 open issues per 50 projects; beyond that nothing is removed.
  Who must act: nobody. Issues that were fixed earlier disappear at the first sync after the update.
