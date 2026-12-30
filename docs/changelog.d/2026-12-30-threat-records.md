- **2026-12-30: A severe threat Amazon GuardDuty found opens an incident record by itself.** **What changed:** where
  GuardDuty is switched on (`[aws_security] guardduty = true`), every open threat rated critical or high gets a record of
  its own, and it closes when the threat is archived, gone from GuardDuty or no longer watched. A notice on your computer
  says how many are new and how severe the worst one is, nothing else. `nimbus incident list --source guardduty` lists
  them, `nimbus incident show <id>` shows one with the other findings of the same attack, and the desktop app has them
  under Incidents. Only the command line and the desktop app are told of these records: the editor, chat, outside agents,
  colleagues' gateways, the HTTP API, handoffs and the on-call push are not (new invariant I75, static rule D61).
  `[incident] guardduty_severities` chooses the severities, and `[]` opens none. GuardDuty switched off in `nimbus.toml`
  closes the open threats at the gateway's next start. **Stated bounds:** findings older than a
  day at the first read of a Region open none until there is new activity; a finding that belongs to an attack sequence
  with an open record gets none of its own; a threat that began longer ago than `[incident] retention_days` gets none by
  itself; no timeline, proposal, runbook or post-mortem for a threat; a page about the same threat is a second record;
  the desktop list does not refresh by itself. Not run against a real AWS account yet. **Who must act:** nobody. Who has
  GuardDuty switched on and wants no records sets `guardduty_severities = []` under `[incident]`.
