- **2026-12-27: SonarQube reads all your projects and issues, or says what it left out (gateway; no schema, invariant or IPC change).**
  What changed: only the first 100 projects were read, and at most 2,000 issues for each batch of 50 projects; the
  rest was left out without a word, and fixed issues of a cut batch stayed. The whole project list is now read, 100
  projects per run, and issues and hotspots 500 per page. A batch of more than 10,000 issues is split into smaller
  ones. What still cannot be read is logged and marks the run as `truncated`.
  Stated bounds: with more than 100 projects, a change is seen within the round (500 projects in about 50 minutes),
  not within 10 minutes; of one project the first 10,000 open issues, resolved vulnerabilities and hotspots are
  read, and of the project list the first 10,000 projects; a failed run starts again at the same 100 projects.
  Who must act: nobody.
