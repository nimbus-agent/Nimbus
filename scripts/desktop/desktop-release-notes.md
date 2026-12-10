<!-- nimbus-desktop-experimental -->
## Desktop app (experimental)

This release includes the Nimbus desktop app. It bundles the Gateway and the `nimbus` CLI, runs from the tray and updates itself. It is **experimental**: the installers are not yet signed by Apple or Microsoft, so your OS warns before the first launch. How to get past the warning on each OS: <https://nimbus-agent.dev/user-guide/install/#desktop-app-experimental>.

| OS | File |
| --- | --- |
| Windows x64 | `nimbus-desktop-windows-x64-setup.exe` |
| macOS Apple silicon | `nimbus-desktop-macos-arm64.dmg` |
| macOS Intel | `nimbus-desktop-macos-x64.dmg` |
| Linux x86_64 | `nimbus-desktop-linux-x86_64.AppImage`, `nimbus-desktop_<version>_amd64.deb`, `nimbus-desktop-<version>-x86_64.rpm` |

On Debian, Ubuntu, Fedora and RHEL, the Nimbus apt and dnf repositories carry the same package as `nimbus`.

Checksums: `SHA256SUMS-desktop`, GPG-signed in `SHA256SUMS-desktop.asc` with the release key. The Linux files also carry their own `.asc`.
