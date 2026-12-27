- **2026-12-26: a new sign-in reaches a connector process that is already running (gateway; no schema, invariant or IPC change).**
  What changed: a connector process reads its credential when it starts. A sign-in or an approved
  `vault set` stopped only the shared bundle and the GitHub, Jira and PagerDuty processes, so GitLab,
  Bitbucket, Slack, Linear, Notion, Confluence, Discord, Jenkins, CircleCI, Kubernetes, Apple,
  Mendeley, Workday, Zoom, HubSpot, Miro, Canva, Figma, Salesforce, Google and Microsoft could go on
  with the old token until idle long enough. Every sign-in now stops the process that read the
  old credential, and a process being started at that moment is not started with it.
  Stated bounds: a call in progress ends on the old process first (at most 10 minutes). A tool
  call prepared before the sign-in may have to be asked again. `connector remove` and an approved
  `vault delete` stop the process in the same way.
  Who must act: nobody.
