- **2026-12-28: `nimbus connector auth <service> --help` shows how to sign in again.** Since 2026-11-29 the general help
  of the program answered first and printed one line, so the steps to create the OAuth app for Google, Microsoft, Slack
  and Notion could not be reached, although `nimbus connector help` sends people there. What changed: the request reaches
  the sign-in help again, but only with no other flag, because `--token --help` would be read as a token. The 27 services
  that sign in with flags each have an entry with their flags and environment variables, there and in
  `nimbus connector help`; 13 of them (AWS, Azure, Google Cloud, Datadog, Sentry and others) had none. Stated bound: for
  the other services the help says that `nimbus connector auth <service>` itself names what is needed. After a sign-in
  the program now prints the scopes it got, a classic GitHub token's among them, or that there are none; for Backstage,
  Statsig and Notion it had printed an empty `Scopes:` line. The page of the infrastructure connector no longer promises
  OpenTofu: the connector calls only `terraform`. Who must act: nobody.
