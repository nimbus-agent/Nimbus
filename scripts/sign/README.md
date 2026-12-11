<!-- scripts/sign/README.md -->
# Code-signing seam

Each signer follows one convention: **cert secrets present → sign; else warn and `exit 0`.**
The pipeline shape is identical signed or unsigned. On macOS that took real work (Phase 9 slice
7a): a notarized `.pkg` needs every Mach-O inside it signed with Developer ID and hardened runtime
first, and a notarized `.dmg` needs the `.app` inside it signed, so the binaries and the app are
signed before their containers.

| Script | Tool | Secret gate |
| --- | --- | --- |
| `sign-windows.ps1` | `signtool` | `WINDOWS_CERT_PFX_BASE64` + `WINDOWS_CERT_PASSWORD` |
| `sign-macos.sh` | `codesign`/`productsign` + `notarytool` + `stapler` (a file, `.dmg` or `.pkg`) | `APPLE_CERT_P12_BASE64` + `APPLE_TEAM_ID` (+ notary creds) |
| `sign-macos-bun.sh` | `codesign` one Bun executable (entitlements, identifier) or `--dylib`; ad hoc without the secrets | same |
| `sign-macos-app.sh` | `codesign` the desktop `.app` inside-out | same |
| `sign-macos-desktop.sh` | the desktop leg: app, rebuilt `.dmg`, notarize, staple, marker | same, and the notary creds are REQUIRED once the cert is set |
| `macos-keychain.sh` | sourced: temp keychain, `macos_notarize` (fails unless `Accepted`) | — |
| `../sign-linux-gpg.sh` | `gpg --detach-sign` | `GPG_PRIVATE_KEY` + `GPG_PASSPHRASE` |
| `../sign-ed25519.ts` | Ed25519 updater sig | `UPDATER_SIGNING_KEY` |

Nimbus currently ships **unsigned-ready**: no cert secrets are configured, so the
Windows/macOS signers no-op (macOS executables are re-signed ad hoc). Linux GPG, Ed25519 updater
signing and the desktop updater's minisign key are already active. Setting up the Apple secrets:
[`docs/release/signing-keys.md` § macOS Developer ID](../../docs/release/signing-keys.md#macos-developer-id).
Windows signing is deferred (owner, 2026-12-11).
