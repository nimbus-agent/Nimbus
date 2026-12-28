- **2026-12-28: `main` tests Windows on two machines, so a slow one no longer turns it red (#2790).** The Windows job
  of a push to `main` ran the whole suite on one machine, and GitHub's `windows-2025` machines differ by a factor of
  two: the same suite took 14 minutes on one and ran into the 25-minute limit on another, on both attempts, with no
  test failing. It runs as two halves now, as pull requests have done since October.
  What changed besides: the halves are no longer cut by a table of per-file times. `main` wrote that table, the first
  job of every pull request fetched it, and all shards of a system had to read the same version of it, or a test file
  could have dropped out unseen. Without a table Bun deals the sorted files out in turn; by the last table that gives
  47.7 and 49.8 minutes of test time on Windows, 26.3 and 26.8 on macOS. `scripts/ci/cross-platform-parity.test.ts`
  tries that rule on the Bun in use, holds every shard set to the whole suite and refuses a table.
  The coverage upload to Codecov runs on Linux alone and sends the two merged reports. It had also run on macOS and
  Windows, where there is no coverage, and had added every file whose name contains "coverage", 18 test sources and
  data files.
  Stated bounds: macOS still runs whole on `main` (17 to 18 minutes of the same 25), because the organisation can run
  only five macOS jobs at once.
