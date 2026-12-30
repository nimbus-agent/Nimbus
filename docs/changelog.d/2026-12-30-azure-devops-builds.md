- **2026-12-30: builds of Azure Pipelines count as deployments and as failing checks, also for code on GitHub.**
  The Azure DevOps sync reads the builds that finished since the last run and the running ones. For a service whose
  settings name the repository, as `azure_devops:<organization>/<project>/<repository>` or as
  `github:<owner>/<repository>`, they are in the deployment frequency, the lead time, the change failure rate,
  `nimbus stats`, the failing checks of `nimbus deploy preflight` and, on an open pull request of yours, the morning
  briefing. A GitHub Actions run and an Azure build of one commit at most an hour apart are one deployment; a build
  that checks a pull request is none. A build's address opens it at once. When builds could not all be read, the
  numbers made of them carry the optional `note`. Opening a ticket by an address that names a project by its old name
  now obeys the list under `[azure_devops]` too.
  **Stated bounds:** the first reading goes back 7 days; at most 1,000 builds a run and 100 running ones in each
  project. Classic release pipelines and the stages inside a build are not read, so a pipeline that deploys in its
  last stage counts as one build of its name. "Partially succeeded" is neither good nor failed. Builds of code on any
  other host count for no service. One commit that goes to staging by one system and to production by the other
  within an hour counts once; `nimbus changelog` lists both. `nimbus deploy annotate` has no provider name for Azure
  Pipelines; `other` works. The briefing does not say when builds are missing. Checked with a real token in a small
  organization: good and failed builds, one of a pull request, opening one by its address; not checked there: code on
  GitHub, forks, more than one page.
  **Who must act:** for builds the token needs a fourth right, Build (Read): sign in again with
  `nimbus connector auth azure_devops`. Without it everything else goes on as before, and the numbers say what may be
  missing. Whoever builds code on GitHub with Azure Pipelines will see more deployments and failing checks than
  before.
