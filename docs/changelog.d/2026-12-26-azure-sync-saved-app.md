- **2026-12-26: the Azure sync runs as the app you saved, not as whoever ran `az login` (gateway; no schema, invariant or IPC change).**
  What changed: the sync ran `az account show` with the saved app's values in the environment, which
  `az` does not read. So it failed, or acted with the rights of the person signed in to `az`. It now
  signs in over HTTPS as the saved app and lists its subscriptions from `management.azure.com`; the
  sync needs no `az` CLI. All subscriptions the app can read are indexed, at most ten pages. Before,
  only the default one of `az` was.
  Who must act: only someone whose saved app has no role: give it the Reader role on the
  subscriptions to index. A refused app is now shown as a failed sync.
