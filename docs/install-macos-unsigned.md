# Installing Nimbus on macOS (Unsigned)

## Why unsigned?

Nimbus v0.1.0 ships unsigned on macOS and Windows. Apple's Developer ID Program costs $99/year + a yearly cert rotation — a recurring cost we're deferring until the product reaches a stable-user milestone. This is an **honest tradeoff**: Gatekeeper's "unidentified developer" dialog requires an extra click, and some users will bounce at that friction. In exchange, we avoid a recurring fee and a vendor-telemetry dependency for a project whose mission is **local-first**.

**The integrity proof is orthogonal to platform code-signing.** Every Nimbus release ships a `SHA256SUMS` manifest GPG-signed with the project key. That signature works on every OS, independent of Gatekeeper or SmartScreen, and is the **real** trust signal. Verify before you install — see [`docs/verify-release-integrity.md`](verify-release-integrity.md).

## Power-User Shortcut

One-liner that downloads the verify helper, verifies the binary, strips the quarantine attribute, and runs:

```bash
# Replace <ver> and <arch> (x64 or arm64 — run `uname -m` to check)
curl -LO https://github.com/nimbus-agent/Nimbus/releases/download/v<ver>/nimbus-headless-macos-<arch>.tar.gz
curl -LO https://github.com/nimbus-agent/Nimbus/releases/download/v<ver>/nimbus-verify.sh
bash nimbus-verify.sh --version <ver>                         # ✅ signature + hash
tar -xzf nimbus-headless-macos-<arch>.tar.gz                  # extracts nimbus-gateway-macos-<arch>, nimbus-cli-macos-<arch>, README, LICENSE
xattr -d com.apple.quarantine ./nimbus-gateway-macos-<arch>   # remove the Gatekeeper quarantine bit
xattr -d com.apple.quarantine ./nimbus-cli-macos-<arch>
./nimbus-gateway-macos-<arch> &                               # start the Gateway in the background
./nimbus-cli-macos-<arch> --help
```

### Picking the right archive

Apple Silicon (M1/M2/M3/M4): download `nimbus-headless-macos-arm64.tar.gz`.
Intel Mac: download `nimbus-headless-macos-x64.tar.gz`.

Run `uname -m` in a terminal: `arm64` → arm64 archive; `x86_64` → x64 archive.

## Finder Workflow (Step by Step)

If you prefer clicking through the UI:

1. Download the archive from the [GitHub Release page](https://github.com/nimbus-agent/Nimbus/releases).
2. Double-click the `.tar.gz` in Finder — macOS extracts it automatically.
3. Open Terminal (Spotlight → "Terminal").
4. `cd Downloads` (or wherever the archive extracted).
5. **Right-click `nimbus-gateway-macos-<arch>` → Open.**
6. Gatekeeper shows: *"macOS cannot verify the developer. Are you sure you want to open it?"* → **Open**.
7. A terminal window launches the Gateway. Leave it running.
8. In a new Terminal: `./nimbus-cli-macos-<arch> --help`.

**Why right-click → Open (not double-click)?** macOS records a one-time Gatekeeper exception only when you explicitly invoke "Open" via the right-click menu. After the first run, subsequent double-clicks work with no prompt.

## Troubleshooting

### "…cannot be opened because the developer cannot be verified."

This is Gatekeeper's default dialog for any unsigned binary. Follow the Finder workflow above (right-click → Open) for a one-time exception. Alternatively from the command line:

```bash
xattr -d com.apple.quarantine ./nimbus-gateway-macos-<arch>
```

### "Killed: 9" on first run

Usually means the binary was downloaded via a browser that stripped the executable bit. Fix:

```bash
chmod +x ./nimbus-gateway-macos-<arch>
```

If the problem persists, the download is likely corrupted — re-run `nimbus-verify.sh` and re-download if hashes don't match.

### Nimbus cannot read a saved secret after an upgrade

Nimbus is not signed with a Developer ID yet, so macOS can refuse a build the keychain items that an earlier build saved. After an upgrade, `nimbus doctor` then shows a `[fail] Vault:` block and the affected connectors read `unauthenticated`. The gateway leaves the secrets you entered in place and says which ones it cannot read. One exception: if your shared Microsoft sign-in is readable, Nimbus copies it over an unreadable Outlook, OneDrive or Teams token at startup, so those connectors keep working (sign in to one again if it used a different account).

- Run each command `nimbus doctor` prints under "Sign in again" (`nimbus connector auth <id>`) and "Store again" (a team entry: `nimbus team vault put`; an extension credential: `nimbus extension credential set`).
- Re-enter any other secret it lists: `nimbus vault set <key>`.
- Reinstall each extension whose publisher it lists. An installed extension must be removed first (`nimbus extension install` refuses one that is still installed), and **removing it also deletes its synced data and the credentials it was granted**, so decide before you remove it:
  - from a registry: `nimbus extension remove <id>`, then `nimbus extension install <id>`;
  - from a local folder: `nimbus extension remove <id>`, then `nimbus extension install <original path>`, adding `--publisher-key <path>` if you gave one the first time.

  The same publisher key is accepted again when Nimbus stored it under its fingerprint (current installs). An older install that kept only `extension.publisher_key.<publisher>` records no fingerprint, so the install is refused even if the key did not change: check the fingerprint the refusal prints against the publisher's, then pass `--accept-publisher-key <fingerprint>`. If the registry names a different key and Nimbus can read no key it trusted for that publisher, the install is refused for the same reason; pass the flag only if you trust the change.
- After reinstalling, run `nimbus doctor` again. A publisher key it still lists under "Publisher keys this build cannot read" is an item for the publisher's older key, which no extension can use: delete each one with `nimbus vault delete <key>` (each delete asks for your approval). Never delete from a report taken before the reinstall.
- Keys Nimbus made for itself (policy, share and tool signing, the federation identity, the chat salt, the backup recovery seed) are deleted with a notice at startup, and Nimbus makes a new one when it next needs it (the policy key at that same startup). Teammates must pair with you again, org policies must be signed again, and a backup made before the upgrade needs the recovery phrase you wrote down then.
- Expect this once per cross-version upgrade until Nimbus ships with a Developer ID signature.

`nimbus vault get <key>` names the key in the same situation. If you ever need to remove an item by hand (not needed in the normal flow): `security delete-generic-password -s dev.nimbus -a <key>`, then restart the gateway.

### "arch: Bad CPU type in executable"

You downloaded the wrong architecture. `uname -m` to check; re-download the matching archive.

## Next Steps

- [`docs/cli-reference.md`](cli-reference.md) — `nimbus` CLI reference
- [`docs/verify-release-integrity.md`](verify-release-integrity.md) — detailed integrity verification
