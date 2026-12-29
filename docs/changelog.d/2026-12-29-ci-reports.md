- **2026-12-29: two CI reports tell the truth again (CI only).** **What changed:** when GitHub has no free computer for a
  job, it ends the job with the result `abandoned`. `scripts/ci/report-ci-health.ts` did not know that word and stopped,
  so the nightly run of 2026-12-29 was red and no issue said why. It now opens its issue and says that the job got no
  computer and should run again. And `junit-reports/` held a committed result file of 518 desktop tests from
  September: the reporting step of every test job counted it, so the end-to-end job showed 574 passed tests when 56 had
  run. The file is gone, and a test refuses a new one. **Stated bounds:** a job still waits for a computer as long as GitHub
  lets it; at most five macOS jobs run at once. **Who must act:** nobody.
