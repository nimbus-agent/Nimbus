- **2026-12-28: `nimbus ghost` and `nimbus conflicts` find teammates' work on a file again (`agents/ghost.ts`, `agents/conflicts.ts`).**
  What changed: once the code of a file was indexed here, both reports looked for a text that no pull request or commit
  contains (the graph's label of a function in the file, `openSession — src/auth/session.ts`), so they always came back
  empty. They also asked for commits under a name the index never uses. Now an item counts when its title or the start
  of its text has the file's whole name, and any folders written in front of it are the file's own. An item shared in
  two namespaces is listed once, in `nimbus huddle` too. The Markdown says "pull request" and "ticket" instead of
  "open pr" and "assigned ticket", because a teammate's answer says neither. In `--json`, `startEntityId` is the file's
  node instead of a function's.
  Without a namespace both ask in every one a teammate has answered in before, as their documentation always said and
  `nimbus huddle` does. That holds for every way to ask: the command line, an assistant (the MCP tools `findConflicts`
  and `getPeerContext`, which could not name a namespace and so never found anything), the HTTP API, a chat channel,
  and a night job with one `file`.
  Teammates learn less. They are asked for their recent items without a word about the file, and `ghost` sends the
  file's name only to those whose items hold it. It used to send the path, with a function's name, to every paired
  teammate, whatever namespace was given, and did so for a file named by its page on a code host (against invariant
  I36) and in a night sweep, where it then threw the answers away. Those two kinds of question now ask nobody, and the
  brief says so. The outbound record marks `agents.conflicts`, `agents.janitor` and `agents.preflight` as asking
  teammates (`mcp+federation`), as it did for the other two; the desktop form says so for `conflicts` and `janitor`
  too, and so does the description of the MCP tool `findConflicts`.
  Stated bounds: a pull request that changes the file without naming it in its title or its first 280 characters is
  not found. A path that begins with a folder other than the indexed one's (`packages/api/src/auth/session.ts`, asked
  in a folder called `web`) counts as another file, but a whole path from another machine that ends in all of the
  file's folders counts, whatever lies above them. Such a path is missed when a folder on macOS or Linux has a space
  in its name. For a file at the top of its folder it is missed too when that folder is called something else there,
  or when a link names a branch with a slash in it. `ghost` leaves out commits, and counts them, when no code indexed
  here has the file. A `symbols` sweep of the two reports nothing.
  Who must act: nobody. A question without a namespace now reaches teammates; one who has not given standing consent
  sees a prompt.
