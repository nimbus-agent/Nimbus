- **2026-12-31: the install check after a release knows the new section of the pushed on-call brief (CI only).**
  Since 12.31.0 a pushed brief shows "Deployments that may matter" after its data freshness. The check of the demo tour
  took that for a mistake and failed. Its section name now comes from the gateway in the test, so a renamed one fails
  before a release. **Who must act:** nobody.
