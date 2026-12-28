- **2026-12-27: the Windows installer no longer stops when another program ends at the wrong moment (`scripts/install/windows/install.ps1`).**
  What changed: before it replaces any file, the installer looks for Nimbus programs that still run. It read the path of each
  running program twice. When a program ended between the two reads, the installer (and `nimbus update`, which runs it) stopped
  with "You cannot call a method on a null-valued expression". It now reads the path once.
  Who must act: nobody. An installation that stopped this way had replaced no file; running it again works.
