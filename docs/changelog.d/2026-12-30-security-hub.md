- **2026-12-30: Nimbus reads what AWS Security Hub reports (service `securityhub`, off until you switch it on).**
  **What changed:** with `security_hub = true` under `[aws_security]` in `nimbus.toml`, Nimbus reads the open findings
  of AWS Security Hub every hour, in up to ten Regions, with the AWS credentials it already holds. It only reads. It
  takes failed checks and vulnerabilities rated medium, high or critical. `nimbus posture` ranks them with the other
  cloud risks. `nimbus security` lists them without a repository, because Security Hub names only a resource. Both
  reports name each Region that could not be read whole, and down to which severity it was. A finding goes at the
  next run after it was repaired or suppressed in AWS, and also when Security Hub is switched off in its Region or
  more severe ones take its place among the 2,000. Whoever may search your index can find one there, as with a Wiz
  finding. Where AWS is connected and Security Hub is not switched on, both reports say so under their gaps. In
  `nimbus posture` an account can now also be named by the name Security Hub gives it. **Stated bounds:** at most
  2,000 findings of a Region, the most severe first; low and informational ones are not read; no link to the AWS
  console; a finding that Wiz reports too is listed twice; the newer Security Hub with its own finding format is not
  read. Tried with the real `aws` program against a stand-in server, not yet against a real AWS account.
  **Who must act:** nobody. Who wants it sets `[aws_security]`, allows the credentials `securityhub:GetFindings`, and
  restarts the gateway. A team policy with a connector allowlist must also name `securityhub`.
