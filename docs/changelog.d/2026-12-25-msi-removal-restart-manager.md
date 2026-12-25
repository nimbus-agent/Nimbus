- **2026-12-25: the Windows desktop installer no longer closes other programs while it removes the headless MSI (installer helper only).**
  What changed: `packages/ui/src-tauri/nsis/nimbus-install-helper.ps1` passes
  `MSIRESTARTMANAGERCONTROL=Disable` to `msiexec /x`. Before, Windows Restart Manager closed any
  program that held one of the package's files open just after the gateway stopped. On GitHub's
  Windows runners that was the runner's own agent, so desktop release builds lost their machine: a
  removal right after the stop lost 18 of 18 machines; the whole fixed helper, run five times on
  each of 20 machines, lost none and left no old file behind.
  Stated bounds: only an upgrade over the headless MSI was affected. Whether it closed programs on
  users' computers is not known.
  Who must act: nobody.
