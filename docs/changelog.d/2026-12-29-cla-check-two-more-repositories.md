- **2026-12-29: The contributor agreement (CLA) is now checked in all ten repositories that take contributions, and
  the weekly audit asks whether the check counts.** **What changed:** the repositories `.github` and `nimbus-trust` had
  no CLA check, so a pull request without a signature could be merged there; both now have the workflow, and the check
  is required on `main`. `audit:cla-coverage` used to look only for the workflow file. It now also reads the rules of
  `main` in each repository and goes red where the check is not required, taking the check's name from the workflow
  itself. **Stated bounds:** the check depends on a third-party action. `docs/cla/README.md` now says what that action
  does not see: above all, it judges a commit that belongs to no GitHub account by the author name written in it, so a
  maintainer looks at the authors of an outside pull request before merging. All 19 outside pull requests merged since
  the check exists are signed. **Who must act:** nobody. A signature given in any Nimbus repository counts in these two
  as well.
