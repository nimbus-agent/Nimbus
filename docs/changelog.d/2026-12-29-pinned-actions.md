- **2026-12-29: the pinned GitHub Actions are up to date (CI only).** Part of the package update over all Nimbus
  repositories; each version is at least three days old. **What changed:** harden-runner v2.24.1, create-github-app-token
  v3.5.0, sonarqube-scan-action v9.0.0, codeql-action v4.39.7, release-please-action v5.0.4, test-reporter v3.3.3,
  codecov-action v7.2.0, setup-node v7.2.0, upload-pages-artifact v5.0.1, bencher v0.6.23 and our own
  verify-npm-provenance. The test reports on a pull request now list the tests inside `describe` blocks too: the old
  reporter left them out. **Stated bounds:** action-gh-release stays at v3.0.4, because only a real release shows whether
  the newer one works; the smaller repositories try it first. **Who must act:** nobody.
