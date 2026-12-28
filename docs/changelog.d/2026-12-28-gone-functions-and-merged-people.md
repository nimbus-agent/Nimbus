- **2026-12-28: functions that are gone leave the graph, and merging two people keeps what both did (no schema change).**
  What changed: a function that vanished from the code left the index (since 2026-12-21) but stayed in the graph. So
  `nimbus ghost` took it for existing, `nimbus impact` still answered about it, and a fleet job that sweeps symbols
  still ran for it. It now leaves both, and its file leaves the graph with the last function in it, unless the
  ownership pass still needs the file. What earlier versions left goes once, at the next start.
  `nimbus people link <id-a> <id-b>` failed with "UNIQUE constraint failed: person.canonical_email" when only the
  second person had an address. When it worked, reviews and assignments stayed with the second person in the graph,
  so `nimbus expert` did not count them for the one who was left. Both are fixed, and a merge that fails changes
  nothing.
  One account is one person, for every service: somebody first known by an account alone, such as a Jira user, is
  joined to the person with the address as soon as an item names both. Only monday.com did this; elsewhere the two
  stayed apart, each with a part of the work. If `[user] me_person_id` in `nimbus.toml` names the one who was joined,
  it now leads to the one who stayed.
  Who must act: nobody. People who are in the index twice are joined by the next item that names both, or with
  `nimbus people link`.
