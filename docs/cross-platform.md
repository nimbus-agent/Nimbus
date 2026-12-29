# Cross-platform support

Windows, macOS, and Linux are equally supported. Every PR runs the full gate on Ubuntu (typecheck, lint, build, tests) and the whole test suite on macOS and Windows too. Pushes to `main` run the full three-platform matrix in parallel. Platform-specific code (IPC, secrets, autostart) lives behind a typed `PlatformServices` abstraction — business logic never knows which OS it's on. OS desktop notifications are delivered on all three (since 2026-10-10; verified live on Windows 11, by tests on macOS and Linux) — see `nimbus notifications status|test` and `[notifications]` in [`cli/gateway.md`](./cli/gateway.md#nimbus-notifications).

| | Windows 10+ | macOS 13+ | Ubuntu 22.04+ † |
|---|---|---|---|
| **Gateway IPC** | Named Pipe | Unix Socket | Unix Socket |
| **Secrets** | DPAPI | Keychain | libsecret |
| **Autostart** | Desktop app only | Desktop app only | Desktop app only |
| **Notifications** | WinRT toast via Windows PowerShell 5.1 | `osascript` (shown as Script Editor) | `notify-send` / `gdbus` (D-Bus) |
| **Config dir** | `%APPDATA%\Nimbus` | `~/Library/…/Nimbus` | `~/.config/nimbus` |
| **Desktop UI** | WebView2 | WKWebView | WebKitGTK |
| **CI runner** | `windows-2025` | `macos-15` | `ubuntu-24.04` |
| **Release** | `.zip` + `.msi` (currently unsigned) † | `.tar.gz` + `.pkg` (currently unsigned) † | `.deb` / `.rpm` + AppImage + GPG-signed apt/yum repo |

† **Ubuntu 22.04 is supported for source builds only.** Pre-built Linux binaries are compiled on Ubuntu 24.04 and require **glibc ≥ 2.39** at runtime (Ubuntu 24.04+, Fedora 40+, Debian 13+, Arch / other current rolling releases). Ubuntu 22.04 LTS, Debian 12, and RHEL 9 (and derivatives) will fail with `GLIBC_2.39 not found`. See [SECURITY.md](./SECURITY.md#linux-runtime-support--glibc-floor) for the canonical supported-distro list and rationale.

† **macOS and Windows installers currently ship unsigned** (signing not yet landed). Cross-platform integrity is provided by the GPG-signed `SHA256SUMS.asc` manifest. macOS Gatekeeper and Windows SmartScreen will prompt on first run; this is expected. Apple Developer notarization and Windows Authenticode signing are deferred to a later point release — see [signing-keys.md](./release/signing-keys.md#v010-signing-cut-line).
