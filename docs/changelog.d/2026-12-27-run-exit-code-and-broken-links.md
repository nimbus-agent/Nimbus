- **2026-12-27: `nimbus run` exits 1 when the run did not finish, and two commands no longer write through a broken link on Windows.**
  What changed: `nimbus run <file>` printed `"status": "error"` and still exited 0, so a script or a CI job took a failed run
  for a success. It now exits 1 when the run failed, was cancelled or stopped to wait for an approval, as `nimbus workflow run`
  already did; the printed result is unchanged. On Windows, `nimbus guard install` over a broken `pre-commit` link and
  `nimbus panic --plan --out` over a broken link created the file the link names. Both now treat the link as an existing file.
  Who must act: nobody. A CI job that runs `nimbus run` turns red where a failed run was hidden until now.
