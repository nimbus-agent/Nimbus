- **2026-12-28: the weekly check of the organization's repositories opens an issue when it is red (CI only).**
  What changed: `org-drift-sweep.yml` compares repository settings, action pins, CLA and review settings and CI times once
  a week. All 22 scheduled runs since 2026-08-03 were red, for changing reasons, and nobody was told. A new last job,
  `weekly-health`, keeps one issue open while the check is red and closes it on the next green run
  (`scripts/ci/report-ci-health.ts`). The checks of pins, CLA, review settings and CI times now ask GitHub for the
  repositories instead of keeping a list each: `nimbus-mcp-servers` and `nimbus-trust` stood in none of them. Two of the
  jobs no longer need a token of the release bot. The baseline of the CI times is measured anew
  (`docs/structure-audit/ci-latency-baseline.json`; the old one was from July), and `cargo-deny-action` moves to v2.1.5.
  Stated bounds: the check of the branch rules still reads its own list (`.github/rulesets/general-branch.json`), which
  lacks `nimbus-mcp-servers`, because a new name there also needs the owner's attestation of who may bypass the rules.
  `nimbus-trust` belongs to no team, so the weekly check stays red until the owner decides about that.
  Who must act: nobody.
