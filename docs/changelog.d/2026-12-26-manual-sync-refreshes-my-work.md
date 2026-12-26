- **2026-12-26: a manual sync of Jira, Linear or PagerDuty refreshes your open work and on-call shifts at once (gateway; no schema, invariant or IPC change).**
  What changed: the list of tickets assigned to you is read at most every 15 minutes, and
  `nimbus connector sync` did not change that for Jira and Linear, so a ticket assigned a minute ago
  was missing from the briefing. A sync you ask for now reads the list, and Jira's and PagerDuty's
  on-call shifts and Jira's alerts, as it already did for GitHub. When the briefing has no
  assigned tickets or reviews to show it now also names a failed refresh as a possible reason.
  Stated bounds: a refresh that fails waits for the next interval or the next manual sync. The
  briefing's Data freshness line still gives the time of the sync, not of the list.
  Who must act: nobody.
