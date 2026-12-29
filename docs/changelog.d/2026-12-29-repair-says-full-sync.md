- **2026-12-29: `nimbus db repair` says when it makes every connector start again.** What changed: after it removes
  orphaned vectors, every connector reads its source again from the start. The help, the text shown without `--yes`, the
  result and the documentation now say so.
  Stated bounds: what the repair does is unchanged.
  Who must act: nobody.
