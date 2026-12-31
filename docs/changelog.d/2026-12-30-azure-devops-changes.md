- **2026-12-30: Azure DevOps tickets can be created and changed, each time only after you approve it.**
  Five changes: create a ticket, comment on one, replace its title or description, set its state, and assign it to
  one person or to nobody. They work in your own workflows, and the model and an outside agent may propose them once
  you switched them on by name with `nimbus connector writes enable azure_devops --wave 2`. The question shows the
  ticket as it is now. A change is sent only for the version it showed: a ticket somebody changed meanwhile is left
  alone. With a list of projects under `[azure_devops]`, only those can be written to.
  The connector library is 0.41.1; with it every connector whose change times out says that the change may have been
  applied, not only that it failed.
  **Stated bounds:** a person is given by sign-in address, and the model or an agent may name only somebody Nimbus
  knows from Azure DevOps. A comment is added even when the ticket changed meanwhile, and when the ticket cannot be
  read the question says so instead of showing it. A mention in a text notifies that person. For a bug, the
  description means its repro steps. Links, parents, due dates, tags and attachments cannot be changed, nothing is
  deleted, and there is no undo: change the ticket again. A new text, state or person cannot be requested from a
  chat. A mistake in the `[azure_devops]` section stops the changes too, and only the log and the sync's error say
  why. Checked in one small real organization: each change, and a ticket changed while the question was open.
  **Who must act:** to change tickets the token needs Work Items (Read & write) in place of Work Items (Read): make
  one and sign in again with `nimbus connector auth azure_devops`. Reading needs nothing new. A team whose policy
  lists the allowed connectors has `azure_devops` there already if it reads tickets.
