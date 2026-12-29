- **2026-12-29: `nimbus db repair` no longer breaks the check of the audit log.** What changed: the repair wrote its own
  audit entry without the hash that links it to the entry before, so `nimbus audit verify` reported a break there from
  then on. The entry is now a link of the chain like every other.
  Stated bounds: a break that an earlier repair left stays reported. No entry was changed or lost by it.
  Who must act: nobody.
