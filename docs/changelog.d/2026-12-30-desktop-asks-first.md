- **2026-12-30: the desktop app asks before it deletes, and says why an action failed.** **What changed:** Delete on a watcher
  or a workflow, and Remove on an extension, acted at once: the question was asked through the browser's `confirm`, which in
  the app answers "yes" without showing anything. They now open the app's own dialog, and Cancel changes nothing. On the
  Watchers and Marketplace pages, an action that fails shows its reason (for example that another extension needs the one you
  remove); before, nothing appeared. A test refuses the browser's dialogs in the app from now on. **Stated bounds:** none.
  **Who must act:** nobody.
