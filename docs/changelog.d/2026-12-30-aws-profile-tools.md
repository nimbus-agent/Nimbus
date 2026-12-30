- **2026-12-30: a stored AWS profile works for the tools, not only for the sync (#2738).** With
  `nimbus connector auth aws --aws-profile <name>` the tools of `aws`, `athena`, `cloudwatch` and
  `sagemaker` failed: they run in a sandbox that cannot read `~/.aws`. The same happened with access
  keys and a profile stored together.
  What changed: the gateway asks the owner's own `aws` for the profile's credential, after a row in
  the egress ledger, and gives the tools that credential and never the profile's name. It renews it
  before it expires, and reads the profile's region when none is stored. The four connectors have a
  slot of their own, so a renewal does not restart the other connectors. A profile that cannot be used
  costs only these four tools, with a text that says what to do. With access keys stored, the profile
  is no longer passed on. The ledger's `credential` class is now `per-run`: one row can stand for
  several requests of the `aws` command.
  Stated bounds: a profile that asks for an MFA code cannot be used by the tools. A run that goes on
  past the credential's end gets AWS's own error; the next one renews it. Terraform and CloudFormation
  runs do not use a stored profile this way; `[iac] aws_role_arn` does. The ledger row says that `aws`
  was asked, not which AWS hosts it reached.
  Who must act: nobody.
