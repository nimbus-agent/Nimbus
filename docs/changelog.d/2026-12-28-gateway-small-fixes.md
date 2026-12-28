- **2026-12-28: small wrong behaviours and wrong texts in the gateway, the CLI and the repository checks (no schema, no new IPC).**
  What changed: a deployment annotation now reports `dora_eligible` from the service's own
  `deploy_environments`, over IPC and over `POST /v1/deployments`, not only for `prod`. The LAN
  method list refuses the `consent` namespace. The updater's `lastError` for a failed download no
  longer keeps a user name and password from a URL. Error messages for AWS, GCP, Sentry and old
  extensions name options and commands that exist, and the `extension approve` usage lists
  `--network`. The D50 invariant rule no longer allows a deleted file. Out-of-date comments and
  test names are corrected.
  Stated bounds: over IPC, a `nimbus.toml` that cannot be read counts only `prod` in the annotation
  reply. Over `POST /v1/deployments` such a file still fails the request, as before.
  Who must act: nobody.
