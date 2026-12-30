- **2026-12-30: `nimbus audit verify` checks the entries after an old `nimbus db repair` too.** What changed: up to 12.27.0
  a repair wrote its own entry without its checksum, and from then on the check stopped there, so a later change to the
  log would have gone unnoticed. The check now names such an entry in plain words and goes on behind it. `nimbus audit
  replay`, `nimbus prove --by-proposer` and the Audit page of the desktop app say the same.
  Stated bounds: such a log keeps failing the check (exit code 1), because nothing can prove that no entry is missing at
  that place. No entry is changed. Only a `db.repair` entry without both hashes is treated this way.
  Who must act: nobody.
