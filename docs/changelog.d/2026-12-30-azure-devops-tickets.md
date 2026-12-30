- **2026-12-30: Azure DevOps tickets are in the index and in the reports, like Jira's and Linear's (V129).**
  `nimbus connector auth azure_devops --org <organization> --token <token>`, or the desktop app, connects one
  organization on `dev.azure.com`. It is read-only; the token needs the rights Work Items (Read) and Project and Team
  (Read). Tickets are in search, `nimbus ask`, the morning briefing with its deadline notices, `nimbus standup`,
  `nimbus pre-mortem "AB#123"` and the on-call handoff. `[azure_devops] projects` limits which projects are read. When
  a project could not be read, the briefing, the stand-up and the pre-mortem say so. A pull request that says `AB#123`
  links to that ticket; before, GitHub's `AB#123` was read as the repository's own `#123`.
  **Stated bounds:** pull requests and builds of Azure DevOps are not read yet, and nothing is changed there. Azure
  DevOps Server is not supported. One organization at a time. Comments and custom fields are not read. The first sync
  reads the last 30 days and the open tickets assigned to you, at most 200 in each project. A due day set by somebody
  more than 12 hours ahead of UTC can be shown a day early. Neither commits nor a ticket's address link tickets. As
  with the other trackers, with `[embedding] provider = "hybrid"` and an OpenAI key the text of tickets is embedded at
  OpenAI. Azure DevOps does not report a change of nothing but a ticket's parent: a ticket assigned to you gets its
  new parent within a day, any other one with its next change. Finish dates are not read as due dates. Checked with a
  real token in a small organization made for it, which showed that the change stream leaves out a ticket's parent;
  Nimbus now asks for it. Not checked: large organizations, and tickets that move between projects.
  **Who must act:** nobody. Links that were made wrongly from `AB#123` go away with `nimbus index regraph`. A team
  whose policy lists the allowed connectors adds `azure_devops` to use it.
