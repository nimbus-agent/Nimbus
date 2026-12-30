- **2026-12-30: The index knows who a Jira or Linear ticket is assigned to, and that stays on this computer.** What
  changed: the sync stores the assignee's account id with the ticket, and their name with the people Nimbus knows. It also
  tells "nobody" from "not known". A name that the tracker hides no longer puts an account id in the place of a name
  already known. Removing Confluence no longer forgets a colleague who only has Jira tickets assigned.
  The ids (`assignee_ids`) are taken out of the HTTP API, of replies to connected programs and paired computers, and of
  what the model's search tools return, for monday.com too, which sent them until now.
  Stated bounds: `nimbus ask` does not use the assignee yet; that comes next. Tickets already stored get it when they
  change, or with `nimbus index rebody`. A monday.com board without an owner column no longer says that nobody has its
  items. A local program that sends its own SQL can still read the ids, as it can read the index file.
  Who must act: whoever reads monday.com's `assignee_ids` over HTTP or MCP no longer gets them.
