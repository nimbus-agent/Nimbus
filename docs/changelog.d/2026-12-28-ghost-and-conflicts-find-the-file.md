- **2026-12-28: `nimbus ghost` and `nimbus conflicts` find teammates' work on a file again (`agents/ghost.ts`, `agents/conflicts.ts`).**
  What changed: once the code of a file was indexed here, both reports looked for a text that no pull request or commit
  contains (the graph's label of a function in the file, `openSession — src/auth/session.ts`), so they always came back
  empty. They also asked for commits under a name the index never uses. Now an item counts when its title or the start
  of its text names the file: the whole name, and no path to another file of that name. Without `--namespace` both ask
  in every namespace a teammate has answered in before, as their documentation always said and `nimbus huddle` does; an
  item shared in two namespaces is listed once. The Markdown says "pull request" and "ticket" instead of "open pr" and
  "assigned ticket", because a teammate's answer says neither. Teammates are sent the file's name; it used to be the
  path and a function's name as well.
  Two kinds of question ask no teammate, and the brief says so: a file named by its page on a code host (invariant I36)
  and a night sweep. `ghost` used to send both to every paired teammate as an expertise question, and then threw the
  answers away. The outbound record marks `agents.conflicts`, `agents.janitor` and `agents.preflight` as asking
  teammates (`mcp+federation`), as it did for the other two; the desktop form says so for `conflicts` and `janitor` too,
  and so does the description of the MCP tool `findConflicts`.
  Stated bounds: a pull request that changes the file without naming it in its title or its first 280 characters is not
  found. `ghost` leaves out commits, and counts them, when no code indexed here has the file. A `symbols` sweep of the
  two reports nothing.
  Who must act: nobody. Without `--namespace` your question now reaches teammates; one who has not given standing
  consent sees a prompt.
