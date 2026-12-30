- **2026-12-30: Azure DevOps pull requests are in the index, in the delivery metrics and in the checks.**
  The sync reads every open pull request, those closed since the last run, and the reviewers' votes. They are in
  search, `nimbus standup`, `nimbus changelog`, `nimbus pre-review <address>`, and, for a service whose settings name
  the repository as `azure_devops:<organization>/<project>/<repository>`, in lead time, `nimbus stats pr-merges`, the
  merge conflicts of `nimbus deploy preflight` and the incident records. A pull request links to the tickets Azure
  DevOps lists on it. Its address opens it at once, as a ticket's does. Tickets and pull requests are read apart: one
  that fails does not stop the other. When pull requests could not all be read, the reports say why; the lead time,
  the merge count and the merge conflicts carry it as an optional `note`, also over HTTP and in the preflight Action,
  and the page of `nimbus statuspage` says that a lead time may be incomplete.
  **Stated bounds:** comments on code and changed files are not read, so `nimbus pre-review` runs no check of the
  areas touched. There is no list of reviews that wait for you. A vote has the time at which Nimbus first saw it. At
  most 1,000 open pull requests are read. A change behind the first 400 characters of the text is seen only together
  with another change, and linked tickets are read again only when the pull request itself changes. A closed one keeps
  the old name after its project or repository is renamed. Scanner findings are not matched to Azure Repos. Checked
  with a real token in a small organization made for it; not checked: forks, more than one page of pull requests, and
  a repository or project that is switched off.
  **Who must act:** for pull requests the token needs a third right, Code (Read): sign in again with
  `nimbus connector auth azure_devops`. Without it everything else goes on as before, and the reports say that no
  pull requests are read.
