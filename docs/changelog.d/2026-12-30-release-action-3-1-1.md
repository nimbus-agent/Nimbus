- **2026-12-30: releases are published with action-gh-release 3.1.1 (CI only).** It had stayed at 3.0.4, because only a
  real release shows whether a new version works; the release 0.39.11 of nimbus-vscode has shown it since. **What
  changed:** the action now checks every uploaded file and fails the step when one cannot be confirmed. The helper behind
  the links to document sections removes HTML tags in a way that code scanning accepts; every heading keeps its address.
  **Stated bounds:** running the publish step of a release a second time replaces its notes, the part about the desktop app
  included, until the desktop workflow runs again. Before, it added the generated part twice.
  **Who must act:** nobody.
