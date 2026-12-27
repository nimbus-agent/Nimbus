- **2026-12-27: an approved action says what it made, with its link (gateway and CLI).**
  What changed: after you approved an action an outside agent proposed, Nimbus always answered "no outcome reference",
  because it looked for the link outside the wrapper every connector's answer comes in. It now prints the link, for
  example of the new Jira ticket or monday.com item, and the agent that proposed it sees the same link. When the
  service gives none (Slack), the line says so.
  Also: `nimbus negotiate` leaves out tickets and pages an agent created only when it knows their link, so from now on
  it can recognise them. Actions approved earlier keep no link.
  Who must act: nobody.
