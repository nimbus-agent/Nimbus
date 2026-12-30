- **2026-12-30: a role pack for security teams.** What changed: `nimbus init` and the desktop onboarding now offer
  SecOps beside Product, DevOps, Developer and FinOps (`nimbus init --role security`, or `nimbus pack install secops`).
  It shows the briefs a security team starts from (`security`, `posture`, `securityIncident`, `supplyChain`,
  `accessReview`, `depsUpdate`, and `oncall`, `ownership`, `why` for what stands next to a finding) and suggests the
  GitHub, AWS, Okta, Snyk, Semgrep, SonarQube, Wiz and GitGuardian connectors.
  Stated bounds: showing is all it does. A brief it does not name still runs, and the six security briefs stay with
  the owner's own command line and desktop app. A pack may not switch on Amazon GuardDuty, AWS Security Hub, Trivy or
  the supply-chain sources; `docs/cli/briefs.md` names the settings to write by hand.
  Who must act: nobody.
