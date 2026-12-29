- **2026-12-29: the weekly check of the branch rules covers the connectors too (CI only).** `nimbus-mcp-servers` was
  the one active code repository missing from `.github/rulesets/general-branch.json`, so nobody would have noticed a
  weakened rule there. **What changed:** it is on the list, the job's token may read it, a test holds the two lists
  equal, and the record of who may bypass the rules
  (`docs/structure-audit/bypass-actors-attestation.json`) is made anew: the owner confirmed on 2026-12-29 that in all
  eight repositories only the organization's administrators may. **Stated bounds:** GitHub shows that field only to an
  administrator, so the weekly job checks the record, not the field, and the record counts for 90 days. **Who must act:**
  the owner, before 2027-03-29, by running `bun run audit:bypass-actors --attest` again.
