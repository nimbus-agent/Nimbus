- **2026-12-30: `nimbus security` shows GitHub's own security alerts (service `github_security`, invariant I74).**
  **What changed:** where GitHub is connected, Nimbus reads the Dependabot, code scanning and leaked-secret alerts of
  the watched repositories every hour and ranks them with the findings of the other scanners. A Dependabot alert and a
  Snyk or Trivy report of the same CVE are one finding. The report says for every repository which of the three lists
  were read, which are off and which the token may not read, so that a missing right never looks like "nothing found".
  The leaked secret is neither asked for nor read; Nimbus rates such an alert high, or critical when GitHub says that
  the secret still works or was seen in public. **Stated bounds:** at most 50 watched repositories and 500 open alerts
  per list; code scanning only for the default branch and only alerts with a security rating; a changed state is seen
  within about an hour and a half with 50 repositories, a changed severity within a day; a CVE that a tool uploaded to
  code scanning names no package and can be listed beside Dependabot's; GitHub's list leaves out generic secrets such
  as private keys and passwords; an alert cannot be triaged from Nimbus. Not run against a GitHub Enterprise Server or
  a repository with real leaked secrets. **Who must act:** owners who want
  these alerts give the token the right to read them: `Dependabot alerts`, `Code scanning alerts` and
  `Secret scanning alerts` for a fine-grained token, `security_events` or `repo` for a classic one. A team
  policy with a connector allowlist must also name `github_security`. Everybody else changes nothing.
