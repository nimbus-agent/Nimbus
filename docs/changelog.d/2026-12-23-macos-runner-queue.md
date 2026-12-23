- **2026-12-23: PRs wait less for a macOS runner (CI only; no change to the app).**
  What changed: GitHub runs at most five macOS jobs at once for the whole organization, and 44% of that day's macOS minutes went to two jobs that no merge requires. A PR is no longer benchmarked on macOS; the nightly run is judged by the same rule instead, and a slowdown opens a `perf-drift` issue. The three desktop upgrade smokes skip a release PR that changes only version strings, as the test jobs already did.
  Stated bounds: a macOS-only slowdown is reported after it merged. The nightly check covers the surfaces the PR check covered (gate class), not the trend surfaces.
  Who must act: nobody.
