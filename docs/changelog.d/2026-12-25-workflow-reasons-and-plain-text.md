- **2026-12-25: a failed workflow says why, and an approval is asked only when it can work.** `nimbus workflow run`
  and `resume` print the reason under each failed step and exit 1 when the run failed, was cancelled or waits for
  approval, with `--json` too (it exited 0). A workflow step that appends to an Obsidian daily note is refused before
  the approval, naming `nimbus connector writes enable obsidian`, while that is off: the write could only fail after
  it. The first approval after a connector was idle waits for it to start (at most 20 seconds) before the 5 seconds
  its current-state read gets, so `Before:` is no longer `unavailable (timeout)`. In the desktop app the Incidents
  findings are sentences instead of internal names, and the HITL page no longer talks about a later sub-project.
