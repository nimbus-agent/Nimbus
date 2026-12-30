- **2026-12-30: Nimbus reads the threats Amazon GuardDuty found (service `guardduty`, off until you switch it on).**
  **What changed:** with `guardduty = true` under `[aws_security]` in `nimbus.toml`, Nimbus reads GuardDuty every five
  minutes in up to ten Regions, with the AWS credentials it already holds. It only reads. `nimbus posture` ranks the
  open threats with the other cloud risks, and `nimbus incident security guardduty:<finding id>` starts from one of
  them. Both reports name each Region that could not be read whole, so that a missing right never looks like "no
  threats". Of the identity behind a threat the user or role name, the session name (often a colleague's e-mail
  address) and the last four characters of the access key are kept, on your computer. Whoever may search your index
  can find a threat there, as with a Wiz finding. Where AWS is connected and GuardDuty is not switched on,
  `nimbus posture` says so under its gaps. **Stated bounds:** the 1,000 most severe open threats of a Region; an
  archived threat is noticed at the next run with up to 100 open threats in a Region, later with more; one taken out
  of the archive without new activity is open here again within a day; sample findings are left out; a threat opens no
  incident record. Tried with the real `aws` program against a stand-in server, not yet against a real AWS account.
  **Who must act:** nobody. Who wants it sets `[aws_security]`, allows the credentials `guardduty:ListDetectors`,
  `guardduty:ListFindings` and `guardduty:GetFindings`, and restarts the gateway. A team policy with a connector
  allowlist must also name `guardduty`.
