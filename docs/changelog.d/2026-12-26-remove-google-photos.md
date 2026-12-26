- **2026-12-26: the Google Photos connector is removed (no schema change, no invariant change; `auth`, `sync`, `resume` and enabling answer with the reason).**
  What changed: Google withdrew the permission to read a photo library, so the connector could not
  sync. It is no longer synced, spawned, bundled or listed. Items already indexed stay and are still
  searchable. A connector you had connected shows as paused with the reason;
  `nimbus connector remove google_photos` deletes its items, captions, grants and saved sign-in.
  `nimbus media understand` covers local files, Google Drive and OneDrive; `--renditions`,
  `--originals` and `prefer_renditions` are accepted and do nothing.
  Stated bounds: an import of photos you pick yourself (Google's Picker) is on the roadmap only.
  Removing your last other Google connector now clears the Google keys even while old photo items
  remain.
  Who must act: nobody.
