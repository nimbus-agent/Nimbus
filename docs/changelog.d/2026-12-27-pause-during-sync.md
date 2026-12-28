- **2026-12-27: pausing a connector while it syncs now holds.**
  What changed: a sync wrote the pause and the interval it had read at its start back when it ended, so a `nimbus connector pause`, `resume` or `set-interval` given during a sync was lost without a word. A finished sync no longer writes either. `set-interval` refuses less than one minute, as the desktop app already did. `nimbus watch pause` and `resume` fail for an id no watcher has, and `nimbus people get` for an id no person has. `nimbus workflow import` says when there is no such file. A second gateway for the same profile says in one sentence that one is already running, instead of printing a stack.
  `nimbus share create` refuses a session with nothing in it, before it asks for an approval.
  Who must act: nobody.
