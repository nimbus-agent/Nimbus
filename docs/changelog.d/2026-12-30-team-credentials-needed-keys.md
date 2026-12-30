- **2026-12-30: a team credential works without the values that its service does not need (invariant I19).** Found with
  two test gateways. **What changed:** a colleague's `nimbus team invoke` was refused with `team_secret_missing` until
  the team entry held every value Nimbus knows for that service, also those it never needs: a Jira entry without the
  site id of the alert tools, a GitLab, Sentry or Datadog entry without its own address, a Bitbucket entry without both
  kinds of sign-in, and some 15 more. Only the values without which the connector does not start are needed now, and the
  message names the missing one. An approved request whose tool fails leaves its row in the audit log too
  (`teamvault.invoke.tool_failed`). **Stated bounds:** an AWS entry needs its access key, secret key and region, and a
  Google Cloud entry its key file: with less, the tool could use your own sign-in on that computer. An address you leave
  out means the service's public one. **Who must act:** nobody.
